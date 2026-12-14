package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/check"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
)

// dispatchSlots bounds how many dispatches run at once on this host; each also
// holds its session for its whole run, so two never interleave in one terminal.
const dispatchSlots = 4

// A dispatch looks at a session, writes only while it is still what was seen,
// and looks again to tell what happened.
//
// ⚠ THE ONE PLACE THE AGENT TYPES INTO A TERMINAL ITSELF. Every write carries the
// facts it was judged under (the foreground process group, a person's typing, the
// screen), and the side that owns the terminal checks them again right before the
// bytes go in: a CLI that exits hands its terminal back to the shell, which would
// run a prompt as a command.
type dispatchTarget interface {
	look(ctx context.Context) (dispatchLook, error)
	// write pastes text, or presses Enter when paste is false, refusing with a
	// code when the session moved since seen. guardOutput also refuses when the
	// program wrote since: the screen that was judged may be gone.
	write(ctx context.Context, seen dispatchLook, text string, paste, guardOutput bool) error
	// press presses one key, by its DISPATCH_KEYS name, refusing with a code when
	// the session moved since seen (the program's output may move: a key is
	// what changes a choice on screen).
	press(ctx context.Context, seen dispatchLook, key string) error
}

type dispatchLook struct {
	activity *protocol.MuxActivity
	screen   activity.Screen
	// The guard: whom the terminal delivers input to, and a person's typing and
	// the program's output as the session engine counts them.
	pgid                int
	inputSeq, outputSeq uint64
	// paste says a multi-line text arrives as one paste.
	paste bool
	// pane is the tmux pane the look read; empty for a native session.
	pane string
	// key names the terminal for the observer (activity.NativeKey, TmuxKey).
	key string
	// bypassWarningAccepted says a start pressed accept on the CLI's bypass
	// warning before this look, whatever the look shows; folderTrustAccepted the
	// same for its folder-trust question.
	bypassWarningAccepted, folderTrustAccepted bool
}

func (l dispatchLook) state() string {
	if l.activity == nil {
		return ""
	}
	return l.activity.State
}

func (l dispatchLook) profile() string {
	if l.activity == nil || l.activity.Profile == nil {
		return ""
	}
	return *l.activity.Profile
}

// dispatcher runs one dispatch against a target. The waits are fields so a spec
// can run the whole sequence in milliseconds.
type dispatcher struct {
	profiles []activity.Profile
	// verifyFor is how long a submitted prompt has to show that the CLI took it.
	verifyFor time.Duration
	pollEvery time.Duration
	// steadyFor is how long a started CLI's prompt has to stay before it counts
	// as ready.
	steadyFor time.Duration
	// settleFor is how long a started CLI may leave the shell in front before
	// that reads as "it did not start".
	settleFor time.Duration
	// keyGap is the pause between two keys: a CLI that reads Escape and the
	// next key together takes them for one Alt-key.
	keyGap time.Duration
	// keysSettle is how long an answer's keys have to leave the question asked
	// before its text goes in (see keys).
	keysSettle time.Duration
	// observer learns of the prompts a dispatch submits and the interrupts and
	// keys it presses; nil leaves it uninformed.
	observer *activity.Observer
	// mark records in a terminal's tool record that this dispatch is about to
	// write a prompt into it, for the AI profile named; nil records nothing.
	mark func(key, profile string)
	// note takes the run's note of the folder the CLI works in (cwd, or the
	// session's own folder when ""), before the first byte of a start or a
	// prompt; nil when the dispatch did not ask for one (noteFolder).
	note func(ctx context.Context, cwd string)
}

// noted takes the folder note when the dispatch asked for one. It goes before
// the first byte, so nothing the run causes is in it.
func (d dispatcher) noted(ctx context.Context, cwd string) {
	if d.note != nil {
		d.note(ctx, cwd)
	}
}

// marked tells the terminal's tool record a prompt of this dispatch goes in
// now: a session check counts the calls that come after it (internal/check).
// It goes before the first byte, so no call the prompt causes comes first.
func (d dispatcher) marked(seen dispatchLook, profile string) {
	if d.mark != nil && seen.key != "" {
		d.mark(seen.key, profile)
	}
}

func newDispatcher(profiles []activity.Profile) dispatcher {
	return dispatcher{profiles: profiles, verifyFor: 3 * time.Second, pollEvery: 250 * time.Millisecond, steadyFor: 2 * time.Second, settleFor: 5 * time.Second, keyGap: 80 * time.Millisecond, keysSettle: 300 * time.Millisecond}
}

// ownPrompt tells the observer a prompt of the dispatch's own is under way in
// the terminal seen; the returned function says it is over.
func (d dispatcher) ownPrompt(seen dispatchLook) func() {
	if d.observer == nil || seen.key == "" {
		return func() {}
	}
	return d.observer.OwnPrompt(seen.key)
}

// interruptKey is the key that stops a turn of the profile id.
func (d dispatcher) interruptKey(id string) string {
	for _, profile := range d.profiles {
		if profile.ID == id && profile.Interrupt != "" {
			return profile.Interrupt
		}
	}
	return "escape"
}

type dispatchError struct{ code, message string }

func (e dispatchError) Error() string { return e.code }

func refuse(code, format string, args ...any) error {
	return dispatchError{code: code, message: fmt.Sprintf(format, args...)}
}

// codeOf is the stable reason an error carries: a session engine's code, or one
// of this file's.
func codeOf(err error) (string, string) {
	var refusal dispatchError
	if errors.As(err, &refusal) {
		return refusal.code, refusal.message
	}
	code := err.Error()
	if code == "INVALID_SESSION_ACTION" {
		return "SESSION_ENGINE_UPDATE_REQUIRED", "The session runs in an older session engine, which takes no automated input"
	}
	if strings.ContainsAny(code, " :") || len(code) > 64 {
		return "DISPATCH_FAILED", truncate(code, 512)
	}
	return code, ""
}

// startDialogs are the folder-trust question and the bypass warning the profile
// id describes; either may be nil.
func (d dispatcher) startDialogs(id string) (trust, warning *activity.Dialog) {
	for _, profile := range d.profiles {
		if profile.ID == id {
			return profile.FolderTrust, profile.BypassWarning
		}
	}
	return nil, nil
}

func (d dispatcher) launch(id string) (*activity.Launch, bool) {
	for _, profile := range d.profiles {
		if profile.ID == id && profile.Launch != nil {
			return profile.Launch, true
		}
	}
	return nil, false
}

func (d dispatcher) wait(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return refuse("DISPATCH_TIMEOUT", "The session did not get there in time")
	case <-timer.C:
		return nil
	}
}

// paste writes text against a fresh look, looking again when only the program's
// output moved (a status line that redrew), up to three times.
func (d dispatcher) paste(ctx context.Context, target dispatchTarget, seen dispatchLook, text string, ready func(dispatchLook) error) (dispatchLook, error) {
	for attempt := 0; ; attempt++ {
		err := target.write(ctx, seen, text, true, true)
		if err == nil || err.Error() != "SEND_OUTPUT_CHANGED" || attempt == 2 {
			return seen, err
		}
		if seen, err = target.look(ctx); err != nil {
			return seen, err
		}
		if err := ready(seen); err != nil {
			return seen, err
		}
	}
}

func readyForPrompt(seen dispatchLook) error {
	if seen.activity == nil {
		return refuse("NOT_JUDGED", "This agent cannot tell what the session is doing")
	}
	if seen.state() != activity.StateIdle {
		return refuse("NOT_READY", "The session is %s; a prompt goes only to an AI CLI that is idle", seen.state())
	}
	return nil
}

func emptyShell(seen dispatchLook) error {
	if seen.activity == nil {
		return refuse("NOT_JUDGED", "This agent cannot tell what the session is doing")
	}
	if seen.state() != activity.StateShell {
		return refuse("NOT_SHELL", "The session is %s, not an empty shell", seen.state())
	}
	return nil
}

// send pastes a prompt into an AI CLI that is waiting for one and, with submit,
// presses Enter and checks that the CLI took it.
func (d dispatcher) send(ctx context.Context, target dispatchTarget, text string, submit bool) (dispatchLook, error) {
	if text == "" {
		return dispatchLook{}, refuse("SEND_EMPTY", "There is no text to send")
	}
	if len(text) > protocol.DispatchTextMax {
		return dispatchLook{}, refuse("SEND_TOO_LONG", "The text is longer than %d bytes", protocol.DispatchTextMax)
	}
	seen, err := target.look(ctx)
	if err != nil {
		return seen, err
	}
	if err := readyForPrompt(seen); err != nil {
		return seen, err
	}
	launch, _ := d.launch(seen.profile())
	if strings.Contains(text, "\n") && !seen.paste && (launch == nil || !launch.Paste) {
		return seen, refuse("SEND_MULTILINE_UNMARKED", "The program would read each line as a prompt of its own")
	}
	// From the paste to the end of its confirmation, a prompt the hooks report
	// is this one, not a person's.
	defer d.ownPrompt(seen)()
	d.noted(ctx, "")
	d.marked(seen, seen.profile())
	if seen, err = d.paste(ctx, target, seen, text, readyForPrompt); err != nil {
		return seen, err
	}
	if seen, err = d.drafted(ctx, target); err != nil || !submit {
		return seen, err
	}
	return d.submit(ctx, target, seen, launch)
}

// drafted waits until the pasted text shows in the input box.
//
// ⚠ AN EMPTY BOX RIGHT AFTER A PASTE IS NOT "TAKEN". Measured with Claude Code
// 2.1.340: the screen read the moment the paste was written still showed the
// empty prompt, and a few hundred milliseconds later the two lines were there.
// Without this wait, an Enter swallowed before the CLI drew the paste would read
// as a prompt it took, because the box looks the same either way.
func (d dispatcher) drafted(ctx context.Context, target dispatchTarget) (dispatchLook, error) {
	deadline := time.Now().Add(d.verifyFor)
	for {
		if err := d.wait(ctx, d.pollEvery); err != nil {
			return dispatchLook{}, err
		}
		seen, err := target.look(ctx)
		if err != nil {
			return seen, err
		}
		switch seen.state() {
		case activity.StateDraft:
			return seen, nil
		case activity.StateIdle:
		default:
			// Nothing was submitted, so the CLI moved on its own: leave it be.
			return seen, refuse("PASTE_UNCONFIRMED", "The session became %s before the text showed", seen.state())
		}
		if time.Now().After(deadline) {
			return seen, refuse("PASTE_UNCONFIRMED", "The text did not show in the input box; Enter was not pressed")
		}
	}
}

// submit presses Enter and waits for the CLI to take the prompt. Enter is pressed
// a second time only while the drafted text still shows: a CLI that is busy with
// the prompt would read that Enter as an answer to whatever it asks next.
func (d dispatcher) submit(ctx context.Context, target dispatchTarget, seen dispatchLook, launch *activity.Launch) (dispatchLook, error) {
	if launch != nil && launch.EnterDelay > 0 {
		if err := d.wait(ctx, launch.EnterDelay); err != nil {
			return seen, err
		}
	}
	for press := 0; press < 2; press++ {
		if err := target.write(ctx, seen, "\r", false, false); err != nil {
			return seen, err
		}
		deadline := time.Now().Add(d.verifyFor)
		for {
			if err := d.wait(ctx, d.pollEvery); err != nil {
				return seen, err
			}
			now, err := target.look(ctx)
			if err != nil {
				return now, err
			}
			if now.state() != activity.StateDraft {
				// Busy, asking something, or back at an empty prompt: the CLI read it.
				return now, nil
			}
			if time.Now().After(deadline) {
				seen = now
				break
			}
		}
	}
	return seen, refuse("SUBMIT_UNCONFIRMED", "The prompt is still in the input box after Enter was pressed twice")
}

// aiInFront checks that an AI CLI owns the session, the one program names
// when given; code is what a dispatch answers when not.
func aiInFront(seen dispatchLook, program, code string) error {
	if seen.activity == nil {
		return refuse("NOT_JUDGED", "This agent cannot tell what the session is doing")
	}
	if seen.profile() == "" {
		return refuse(code, "The session is %s, not an AI CLI", seen.state())
	}
	if program != "" && seen.profile() != program {
		return refuse(code, "%s is in front, not %s", seen.profile(), program)
	}
	return nil
}

// askSignature is what a look says is asked: the state and the hooks' ask.
func askSignature(seen dispatchLook) string {
	if seen.activity == nil || seen.activity.Ask == nil {
		return seen.state()
	}
	encoded, _ := json.Marshal(seen.activity.Ask)
	return seen.state() + "\x00" + string(encoded)
}

// keys answers an AI CLI that is waiting: it presses keys in order, then types
// text (pasted where the CLI takes a paste) and, with submit, presses Enter, and
// waits until the state or the question changed.
//
// ⚠ WHAT A KEY MEANS IS THE CLI'S BUSINESS. The agent checks only that the
// same program is still in front and nobody typed (the guard every write
// carries), and that the CLI still waits for a short while after the keys
// (settle) before text goes in: keys that already answered the question leave
// text unwritten rather than typed into whatever comes next, and say so
// (KEYS_TEXT_UNWRITTEN). The keys stay pressed; the answer is not a success, so
// the text is never lost without a word. The observer hears of the keys
// (NoteKeys), so a turn they ended reads as ended at once.
func (d dispatcher) keys(ctx context.Context, target dispatchTarget, keys []string, text string, submit bool, program string) (dispatchLook, error) {
	if len(keys) == 0 && text == "" {
		return dispatchLook{}, refuse("KEYS_EMPTY", "There are no keys and no text to send")
	}
	if len(text) > protocol.DispatchTextMax {
		return dispatchLook{}, refuse("SEND_TOO_LONG", "The text is longer than %d bytes", protocol.DispatchTextMax)
	}
	seen, err := target.look(ctx)
	if err != nil {
		return seen, err
	}
	waiting := func(look dispatchLook) error {
		if err := aiInFront(look, program, "NOT_WAITING"); err != nil {
			return err
		}
		if look.state() != activity.StateWaiting {
			return refuse("NOT_WAITING", "The session is %s; keys go only to an AI CLI that is asking something", look.state())
		}
		return nil
	}
	if err := waiting(seen); err != nil {
		return seen, err
	}
	launch, _ := d.launch(seen.profile())
	if strings.Contains(text, "\n") && !seen.paste && (launch == nil || !launch.Paste) {
		return seen, refuse("SEND_MULTILINE_UNMARKED", "The program would read each line as a prompt of its own")
	}
	before := askSignature(seen)
	d.marked(seen, seen.profile())
	for i, key := range keys {
		if i > 0 {
			if err := d.wait(ctx, d.keyGap); err != nil {
				return seen, err
			}
		}
		if err := target.press(ctx, seen, key); err != nil {
			return seen, err
		}
	}
	if len(keys) > 0 && d.observer != nil && seen.key != "" {
		d.observer.NoteKeys(seen.key)
	}
	if text != "" {
		if len(keys) > 0 {
			if seen, err = d.settle(ctx, target, seen, before); err != nil {
				return seen, err
			}
		}
		defer d.ownPrompt(seen)()
		if seen, err = d.paste(ctx, target, seen, text, waiting); err != nil {
			return seen, err
		}
		if submit {
			if launch != nil && launch.EnterDelay > 0 {
				if err := d.wait(ctx, launch.EnterDelay); err != nil {
					return seen, err
				}
			}
			if err := target.write(ctx, seen, "\r", false, false); err != nil {
				return seen, err
			}
		}
	}
	for {
		if err := d.wait(ctx, d.pollEvery); err != nil {
			return seen, refuse("KEYS_NO_EFFECT", "The session still asks the same thing")
		}
		now, err := target.look(ctx)
		if err != nil {
			return now, err
		}
		seen = now
		if askSignature(now) != before {
			return now, nil
		}
	}
}

// settle looks at the session for keysSettle after an answer's last key and
// gives the look that says the same question is still asked, for the text to go
// into; keys that changed what is asked leave the text unwritten.
//
// ⚠ ONE LOOK RIGHT AFTER THE KEYS IS NOT ENOUGH. The CLI redraws after a key it
// took, and until then the screen still shows the question the keys answered.
// Measured with Claude Code 2.1.346 in tmux: the idle prompt after a rejected
// plan 40 to 50 ms after Enter, the moved cursor on a question's text row
// under 20 ms after the key. The window is several times the slowest of those,
// for a loaded host. A look that differs at any point ends it: the text is not
// typed into whatever came next.
func (d dispatcher) settle(ctx context.Context, target dispatchTarget, seen dispatchLook, before string) (dispatchLook, error) {
	deadline := time.Now().Add(d.keysSettle)
	for {
		if err := d.wait(ctx, d.keyGap); err != nil {
			return seen, err
		}
		now, err := target.look(ctx)
		if err != nil {
			return now, err
		}
		if askSignature(now) != before {
			return now, refuse("KEYS_TEXT_UNWRITTEN", "The keys answered the question before the text could be typed")
		}
		if !time.Now().Before(deadline) {
			return now, nil
		}
	}
}

// interrupt stops an AI CLI's turn with its interrupt key and waits until the
// CLI is idle. An idle CLI has no turn to stop and gets nothing.
func (d dispatcher) interrupt(ctx context.Context, target dispatchTarget, program string) (dispatchLook, error) {
	seen, err := target.look(ctx)
	if err != nil {
		return seen, err
	}
	if err := aiInFront(seen, program, "NOT_AI_CLI"); err != nil {
		return seen, err
	}
	switch seen.state() {
	case activity.StateIdle, activity.StateDraft:
		return seen, nil
	case activity.StateBusy, activity.StateWaiting:
	default:
		return seen, refuse("NOT_READY", "The session is %s; there is no turn this agent can tell to stop", seen.state())
	}
	if err := target.press(ctx, seen, d.interruptKey(seen.profile())); err != nil {
		return seen, err
	}
	if d.observer != nil && seen.key != "" {
		d.observer.NoteInterrupt(seen.key)
	}
	for {
		if err := d.wait(ctx, d.pollEvery); err != nil {
			return seen, refuse("INTERRUPT_NO_EFFECT", "The CLI did not stop in time")
		}
		now, err := target.look(ctx)
		if err != nil {
			return now, err
		}
		seen = now
		switch now.state() {
		case activity.StateIdle, activity.StateDraft:
			return now, nil
		}
	}
}

// start types a CLI's command line into an empty shell and waits until the CLI
// asks for a prompt.
//
// With the consent, in a mode that asks before nothing, it answers the CLI's own
// first-time warning about that mode and its question about trusting the folder
// cwd names (acceptDialog) when the profile's BypassWarning or FolderTrust
// matches the screen whole, the question naming that folder. Any other question,
// or one after those, answers START_WAITING as before: a person decides.
func (d dispatcher) start(ctx context.Context, target dispatchTarget, program, model, effort, mode, cwd string, consent startConsent) (dispatchLook, error) {
	launch, ok := d.launch(program)
	if !ok {
		return dispatchLook{}, refuse("PROGRAM_NOT_STARTABLE", "This agent does not know how to start %q", program)
	}
	argv, err := launch.Argv(model, effort, mode)
	if err != nil {
		return dispatchLook{}, err
	}
	line, err := activity.CommandLine(argv, cwd)
	if err != nil {
		return dispatchLook{}, err
	}
	seen, err := target.look(ctx)
	if err != nil {
		return seen, err
	}
	if seen.profile() == program && seen.state() == activity.StateIdle {
		return seen, refuse("ALREADY_RUNNING", "%s is already waiting for a prompt in this session", program)
	}
	if err := emptyShell(seen); err != nil {
		return seen, err
	}
	d.noted(ctx, cwd)
	d.marked(seen, program)
	if seen, err = d.paste(ctx, target, seen, line, emptyShell); err != nil {
		return seen, err
	}
	// The shell's rows stay above an inline CLI: they are not the CLI's screen.
	if d.observer != nil {
		d.observer.Launching(seen.key, seen.screen, line)
	}
	if err := target.write(ctx, seen, "\r", false, false); err != nil {
		return seen, err
	}
	// ⚠ THE CONSENT COVERS TWO DIALOGS, AND ONLY IN THE MODES IT IS ABOUT. It is
	// the owner's word that this workflow may start a CLI that asks before nothing,
	// so it answers only the CLI's warning about exactly that and its question
	// about trusting the folder this start named, and never in a mode that asks.
	var trust, warning *startDialog
	if mode == "bypass" || mode == "planBypass" {
		trustDialog, warningDialog := d.startDialogs(program)
		if consent.folderTrust && trustDialog != nil {
			trust = &startDialog{dialog: trustDialog, what: "folder-trust question", check: folderNamed(cwd)}
		}
		if consent.bypassWarning && warningDialog != nil {
			warning = &startDialog{dialog: warningDialog, what: "bypass warning"}
		}
	}
	finish := func(look dispatchLook, err error) (dispatchLook, error) {
		look.folderTrustAccepted = trust != nil && trust.accepted
		look.bypassWarningAccepted = warning != nil && warning.accepted
		return look, err
	}
	began := time.Now()
	var idleSince time.Time
	for {
		if err := d.wait(ctx, d.pollEvery); err != nil {
			return finish(seen, refuse("START_TIMEOUT", "%s did not become ready in time", program))
		}
		now, err := target.look(ctx)
		if err != nil {
			return finish(now, err)
		}
		seen = now
		if now.state() != activity.StateIdle {
			idleSince = time.Time{}
		}
		if now.profile() == program {
			switch now.state() {
			case activity.StateIdle:
				// ⚠ THE FIRST PROMPT IS NOT READY. Measured with Codex 0.175.0: its
				// prompt drew, and a second later a question about hooks to trust
				// covered it. Ready is a prompt that stays.
				if idleSince.IsZero() {
					idleSince = time.Now()
				}
				if time.Since(idleSince) >= d.steadyFor {
					return finish(now, nil)
				}
			case activity.StateWaiting:
				// Claude Code 2.1.346 asks about the folder first and warns about the
				// mode after; either may come alone, and the order is not relied on.
				step := shownDialog(now.screen.Lines, trust, warning)
				if step != nil && !step.accepted {
					answered, err := d.acceptDialog(ctx, target, now, step, program)
					if err != nil {
						return finish(answered, err)
					}
					step.accepted, step.acceptedAt, seen = true, time.Now(), answered
					continue
				}
				// The CLI has not drawn over the dialog it took yet.
				if step != nil && time.Since(step.acceptedAt) < d.steadyFor {
					continue
				}
				if took := acceptedDialogs(trust, warning); took != "" {
					return finish(now, refuse("START_WAITING", "%s started, %s accepted, and it is asking something else first", program, took))
				}
				// A sign-in question, or one the consent does not cover: the caller decides.
				return finish(now, refuse("START_WAITING", "%s started and is asking something first", program))
			}
			continue
		}
		if now.state() == activity.StateShell && time.Since(began) > d.settleFor {
			return finish(now, refuse("START_FAILED", "The shell is back at its prompt: %s did not start", program))
		}
	}
}

// startConsent is what a start may answer for its caller's owner: the CLI's
// warning about a mode that asks before nothing, and its question about trusting
// the folder the start named. The server sets both only for a workflow whose
// owner allowed such a mode (allowBypass).
type startConsent struct {
	bypassWarning, folderTrust bool
}

// startDialog is a dialog a start may answer, and whether it did.
type startDialog struct {
	dialog *activity.Dialog
	what   string
	// check says why a matched dialog must not be answered, or "".
	check      func(activity.DialogMatch) string
	accepted   bool
	acceptedAt time.Time
}

// shownDialog is the step whose dialog the screen shows whole, or nil.
func shownDialog(lines []string, steps ...*startDialog) *startDialog {
	for _, step := range steps {
		if step == nil {
			continue
		}
		if _, ok := step.dialog.Match(lines); ok {
			return step
		}
	}
	return nil
}

// acceptedDialogs names the dialogs a start accepted, for its message.
func acceptedDialogs(steps ...*startDialog) string {
	var took []string
	for _, step := range steps {
		if step != nil && step.accepted {
			took = append(took, "its "+step.what+" was")
		}
	}
	return strings.Join(took, " and ")
}

// folderNamed checks that a folder-trust question names the folder a start's cwd
// names, as the CLI writes it: absolute, the home folder expanded, every
// symbolic link resolved. Claude Code 2.1.346 wrote the physical folder for a
// start through a link (measured 2026-12-14).
//
// ⚠ NO FOLDER, NO ANSWER. A start without a cwd runs in whatever folder the
// shell was in; the consent is for the folder the step named, so the question
// goes to a person. So does a folder that cannot be resolved, and a question that
// names any other folder: compared whole, as the matcher read it.
func folderNamed(cwd string) func(activity.DialogMatch) string {
	return func(match activity.DialogMatch) string {
		folder, err := namedFolder(cwd)
		switch {
		case err != nil:
			return "the folder this start named could not be resolved"
		case match.Path != folder:
			return "it names a folder this start did not name"
		}
		return ""
	}
}

// namedFolder is the folder a start's cwd names, resolved.
func namedFolder(cwd string) (string, error) {
	switch {
	case cwd == "":
		return "", errors.New("no folder")
	case cwd == "~" || strings.HasPrefix(cwd, "~/"):
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		cwd = filepath.Join(home, cwd[1:])
	case !strings.HasPrefix(cwd, "/"):
		return "", errors.New("not absolute")
	}
	return filepath.EvalSymlinks(cwd)
}

// acceptDialog answers a dialog the profile describes with the option the caller
// wants: it moves the cursor to the row that says so, reads the screen again, and
// presses Enter only while that read shows the whole dialog with that row
// selected, and passes the step's check (the folder) every time. A move the CLI
// did not take is pressed again, at most three times. Anything else
// answers START_WAITING and sends nothing more.
//
// ⚠ THE ROW IS FOUND BY WHAT IT SAYS, AND CHECKED AGAIN BEFORE ENTER. The keys
// move a cursor; what Enter then chooses is whatever is selected by then. Claude
// Code 2.1.346 redraws a moved cursor in under 20 ms (measured in tmux on the plan
// dialog), so the second read waits a key gap and gives the redraw up to
// keysSettle; a read where the dialog is not the one matched ends it at once.
func (d dispatcher) acceptDialog(ctx context.Context, target dispatchTarget, seen dispatchLook, step *startDialog, program string) (dispatchLook, error) {
	stop := func(look dispatchLook, why string) (dispatchLook, error) {
		return look, refuse("START_WAITING", "%s started and is asking something first (%s)", program, why)
	}
	checked := func(match activity.DialogMatch) string {
		if step.check == nil {
			return ""
		}
		return step.check(match)
	}
	dialog := step.dialog
	match, ok := dialog.Match(seen.screen.Lines)
	if !ok {
		return stop(seen, "not the "+step.what+" this agent knows")
	}
	if why := checked(match); why != "" {
		return stop(seen, "a "+step.what+": "+why)
	}
	// ⚠ A KEY CAN BE LOST, SO A MOVE THAT DID NOTHING IS PRESSED AGAIN. Claude Code
	// 2.1.346 once dropped the Down pressed on its folder-trust question in a workflow
	// run on a loaded host; the question had drawn about 0.5 seconds after the command
	// line. Twelve probes that pressed it 4 to 7 ms after it drew were all taken
	// (2026-12-14). So when a read still shows the same dialog without the accept option
	// selected, the keys are pressed again from where the cursor is, at most moveTries
	// times. The move is never
	// trusted: Enter waits for a read that shows the accept option selected. A late key
	// that wraps the cursor afterwards (Down does, from the last row) can only make Enter
	// choose the other option, which declines.
	const moveTries = 3
moves:
	for try := 1; ; try++ {
		key, steps := "down", match.Accept-match.Selected
		if steps < 0 {
			key, steps = "up", -steps
		}
		for i := 0; i < steps; i++ {
			if i > 0 {
				if err := d.wait(ctx, d.keyGap); err != nil {
					return stop(seen, "no time left to answer it")
				}
			}
			if err := target.press(ctx, seen, key); err != nil {
				return stop(seen, "the session moved before it could be answered")
			}
		}
		deadline := time.Now().Add(d.keysSettle)
		for {
			if err := d.wait(ctx, d.keyGap); err != nil {
				return stop(seen, "no time left to answer it")
			}
			now, err := target.look(ctx)
			if err != nil {
				return stop(seen, "the session could not be read again")
			}
			again, ok := dialog.Match(now.screen.Lines)
			if !ok || now.profile() != program || now.state() != activity.StateWaiting {
				return stop(now, "the "+step.what+" changed before it was accepted")
			}
			if why := checked(again); why != "" {
				return stop(now, "a "+step.what+": "+why)
			}
			if again.Selected == again.Accept {
				seen = now
				break moves
			}
			if !time.Now().Before(deadline) {
				if try == moveTries {
					return stop(now, "the option to accept did not become the selected one")
				}
				match, seen = again, now
				continue moves
			}
		}
	}
	if err := target.press(ctx, seen, "enter"); err != nil {
		return stop(seen, "the session moved before it could be answered")
	}
	return seen, nil
}

// screenLines bounds the rows a `screen` answer carries to the contract's limits.
func screenLines(lines []string) []string {
	if len(lines) > 500 {
		lines = lines[len(lines)-500:]
	}
	out := make([]string, len(lines))
	for i, line := range lines {
		out[i] = truncate(line, 2048)
	}
	return out
}

func truncate(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

// sessionLocks holds each session for one dispatch at a time.
type sessionLocks struct {
	mu   sync.Mutex
	held map[string]bool
}

func (l *sessionLocks) claim(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.held == nil {
		l.held = map[string]bool{}
	}
	if l.held[key] {
		return false
	}
	l.held[key] = true
	return true
}

func (l *sessionLocks) release(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.held, key)
}

// nativeDispatch dispatches into a native session through its helper, whose
// `send` checks the guard again at the PTY writer.
type nativeDispatch struct {
	client   *nativeSession.Client
	observer *activity.Observer
	id       string
}

func (n nativeDispatch) look(ctx context.Context) (dispatchLook, error) {
	reply, err := n.client.Request(ctx, nativeSession.Request{Action: "tail", ID: n.id})
	if err != nil {
		return dispatchLook{}, err
	}
	info := reply.Info
	if info == nil || info.Activity == nil || info.PID == nil {
		return dispatchLook{}, refuse("SESSION_ENGINE_UPDATE_REQUIRED", "The session engine did not report the facts a dispatch needs")
	}
	facts := info.Activity
	screen := activity.Screen{Lines: reply.Lines, CursorX: facts.CursorX, CursorY: facts.CursorY}
	pass := n.observer.Begin()
	judged := pass.Observe(activity.Target{
		Key:            activity.NativeKey(n.id),
		ShellPID:       *info.PID,
		ForegroundPgid: facts.ForegroundPgid,
		LastOutputAt:   facts.LastOutputAt,
		HumanInputAt:   facts.LastInputAt,
		Screen:         func() (activity.Screen, bool) { return screen, true },
	})
	return dispatchLook{activity: judged, screen: screen, pgid: facts.ForegroundPgid, inputSeq: facts.InputSeq, outputSeq: facts.OutputSeq, paste: facts.BracketedPaste, key: activity.NativeKey(n.id)}, nil
}

// press writes the key's bytes through the helper's guarded send. A helper
// that predates keys other than Enter refuses them as an unknown key.
func (n nativeDispatch) press(ctx context.Context, seen dispatchLook, key string) error {
	bytes, ok := nativeSession.KeyBytes[key]
	if !ok {
		return refuse("KEY_UNKNOWN", "This agent does not know the key %q", key)
	}
	guard := &nativeSession.SendGuard{Pgid: seen.pgid, InputSeq: seen.inputSeq}
	_, err := n.client.Request(ctx, nativeSession.Request{Action: "send", ID: n.id, Data: bytes, Send: guard})
	if err != nil && err.Error() == "SEND_INVALID_KEY" && bytes != "\r" {
		return refuse("SESSION_ENGINE_UPDATE_REQUIRED", "The session runs in an older session engine, which presses no key but Enter")
	}
	return err
}

func (n nativeDispatch) write(ctx context.Context, seen dispatchLook, text string, paste, guardOutput bool) error {
	guard := &nativeSession.SendGuard{Paste: paste, Pgid: seen.pgid, InputSeq: seen.inputSeq}
	if guardOutput {
		output := seen.outputSeq
		guard.OutputSeq = &output
	}
	_, err := n.client.Request(ctx, nativeSession.Request{Action: "send", ID: n.id, Data: text, Send: guard})
	return err
}

// dispatchResult turns a dispatch's last look and error into the frame's result.
func dispatchResult(command protocol.AgentDispatch, seen dispatchLook, err error) protocol.DispatchResult {
	result := protocol.NewDispatchResult()
	result.CommandID = command.CommandID
	result.Code = "ok"
	result.Activity = seen.activity
	result.BypassWarningAccepted = seen.bypassWarningAccepted
	result.FolderTrustAccepted = seen.folderTrustAccepted
	if err != nil {
		result.Code, result.Message = codeOf(err)
	}
	if command.Action == "screen" && err == nil {
		result.Lines = screenLines(seen.screen.Lines)
	}
	if result.Lines == nil {
		result.Lines = []string{}
	}
	return result
}

// handleDispatch runs one dispatch frame and answers it, whatever happens: the
// caller waits on commandId, and silence would leave it waiting.
func (a *Agent) handleDispatch(ctx context.Context, command protocol.AgentDispatch) {
	if !a.client.Connected() {
		return
	}
	a.dispatched.note(dispatchKey(command), time.Now())
	seen, err := a.runDispatch(ctx, command)
	result := dispatchResult(command, seen, err)
	a.logger.Info("Ran dispatch",
		log.F("action", command.Action),
		log.F("backend", command.Backend),
		log.F("code", result.Code),
		log.F("textBytes", len(command.Text)))
	// Counted and sent under one lock, so a heartbeat sees the count move exactly
	// when a result is ahead of it on the socket (sendHeartbeat). A look writes
	// nothing and changes no session.
	a.answerOrder.Lock()
	defer a.answerOrder.Unlock()
	if command.Action != "screen" {
		a.answered.Add(1)
	}
	a.client.Send(&protocol.DispatchResultFrame{Result: result})
}

// answeredCount is how many dispatch results that may have changed a session
// this agent has sent.
func (a *Agent) answeredCount() uint64 {
	a.answerOrder.Lock()
	defer a.answerOrder.Unlock()
	return a.answered.Load()
}

// dispatchKey names the session a dispatch is for: its backend and its id.
func dispatchKey(command protocol.AgentDispatch) string {
	return command.Backend + ":" + deref(command.SessionID) + deref(command.TmuxID)
}

func (a *Agent) runDispatch(ctx context.Context, command protocol.AgentDispatch) (dispatchLook, error) {
	if a.dispatchOff {
		return dispatchLook{}, refuse("DISPATCH_DISABLED", "This host's agent config turns automated input off")
	}
	select {
	case a.dispatchSlots <- struct{}{}:
		defer func() { <-a.dispatchSlots }()
	default:
		return dispatchLook{}, refuse("AGENT_BUSY", "The agent is already running the maximum number of dispatches")
	}
	key := dispatchKey(command)
	if !a.dispatchLocks.claim(key) {
		return dispatchLook{}, refuse("SESSION_BUSY", "Another dispatch is working in this session")
	}
	defer a.dispatchLocks.release(key)
	return dispatchWith(ctx, a.activity, a.nativeClient, a.notes, command)
}

// Dispatch runs one dispatch for a caller on this host itself (`pdmux-agent
// session send`), through the same judging and guards as one from the server.
func Dispatch(ctx context.Context, observer *activity.Observer, native *nativeSession.Client, command protocol.AgentDispatch) protocol.DispatchResult {
	seen, err := dispatchWith(ctx, observer, native, check.NoteStore{}, command)
	return dispatchResult(command, seen, err)
}

// runNoter is the dispatcher's note for a start or a prompt that asked for one
// (noteFolder): it notes the folder (cwd, else the session's own, which folder
// answers) and keeps the note under the dispatch's commandId. nil when the
// dispatch did not ask, or there is nowhere to keep it.
//
// ⚠ NOTHING OF THE NOTE IS LOGGED: it holds the folder, and file names stay
// hashes (internal/check/note.go).
func runNoter(notes check.NoteStore, command protocol.AgentDispatch, folder func(ctx context.Context, session string) (string, bool)) func(ctx context.Context, cwd string) {
	if !command.NoteFolder || notes.Dir == "" || command.Action != "start" && command.Action != "send" {
		return nil
	}
	session := deref(command.TmuxID)
	if command.Backend == "native" {
		session = strings.ToLower(deref(command.SessionID))
	}
	return func(ctx context.Context, cwd string) {
		dir, ok := "", false
		if cwd != "" {
			resolved, err := namedFolder(cwd)
			dir, ok = resolved, err == nil
		} else if folder != nil {
			dir, ok = folder(ctx, session)
		}
		if !ok || dir == "" {
			// No note: the check says it cannot tell.
			return
		}
		note, keep := check.TakeNote(ctx, dir, check.DefaultNoteLimits, time.Now())
		if !keep {
			return
		}
		note.Backend, note.Session = command.Backend, session
		_ = notes.Write(command.CommandID, note, time.Now())
	}
}

func dispatchWith(ctx context.Context, observer *activity.Observer, native *nativeSession.Client, notes check.NoteStore, command protocol.AgentDispatch) (dispatchLook, error) {
	if observer == nil {
		return dispatchLook{}, refuse("DISPATCH_UNSUPPORTED", "This agent does not judge sessions")
	}
	var target dispatchTarget
	switch {
	case command.Backend == "native" && command.SessionID != nil:
		if native == nil {
			return dispatchLook{}, refuse("SESSION_NOT_FOUND", "This agent runs no native sessions")
		}
		target = nativeDispatch{client: native, observer: observer, id: *command.SessionID}
	case command.Backend == "tmux" && command.TmuxID != nil:
		target = tmuxDispatch{
			tmux:     sys.ResolveBinary("tmux", ""),
			observer: observer,
			snapshot: activity.Snapshot,
			profiles: observer.Profiles(),
			id:       *command.TmuxID,
			buffer:   "pdmux-dispatch-" + command.CommandID,
		}
	default:
		return dispatchLook{}, refuse("SESSION_NOT_FOUND", "The dispatch names no session")
	}
	timeout := time.Duration(command.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	d := newDispatcher(observer.Profiles())
	d.observer = observer
	if dir := observer.HookDir(); dir != "" {
		records := activity.ToolRecord{Dir: dir}
		d.mark = func(key, profile string) { _ = records.Mark(key, command.CommandID, profile, time.Now()) }
	}
	d.note = runNoter(notes, command, PathResolver{Home: term.HomeDir(), Native: native, Tmux: HostTmux}.base)
	return d.run(ctx, target, command)
}

// run carries out one dispatch frame against a target.
func (d dispatcher) run(ctx context.Context, target dispatchTarget, command protocol.AgentDispatch) (dispatchLook, error) {
	switch command.Action {
	case "screen":
		return target.look(ctx)
	case "send":
		return d.send(ctx, target, command.Text, command.Submit)
	case "keys":
		return d.keys(ctx, target, command.Keys, command.Text, command.Submit, deref(command.Program))
	case "interrupt":
		return d.interrupt(ctx, target, deref(command.Program))
	case "start":
		return d.start(ctx, target, deref(command.Program), deref(command.Model), deref(command.Effort), command.PermissionMode, deref(command.Cwd), startConsent{bypassWarning: command.AcceptBypassWarning, folderTrust: command.AcceptFolderTrust})
	}
	return dispatchLook{}, refuse("DISPATCH_UNSUPPORTED", "This agent does not know the action %q", command.Action)
}

func deref(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}
