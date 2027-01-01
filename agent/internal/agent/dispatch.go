package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/check"
	"github.com/podosoft-dev/pdmux/agent/internal/codexown"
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
	// clear empties the command line of the shell in front and looks at the fresh
	// one, refusing NOT_SHELL when it cannot be sure of it (clearLine).
	clear(ctx context.Context) (dispatchLook, error)
}

type dispatchLook struct {
	activity *protocol.MuxActivity
	screen   activity.Screen
	// drawn reads the rows around the cursor with their attributes
	// (activity.OnlyHint); nil where the session's engine cannot say, as one
	// from before agent 0.1.54.
	drawn func(ctx context.Context) ([]string, error)
	// The guard: whom the terminal delivers input to, and a person's typing and
	// the program's output as the session engine counts them.
	pgid                int
	inputSeq, outputSeq uint64
	// paste says a multi-line text arrives as one paste.
	paste bool
	// guardOutput has press refuse SEND_OUTPUT_CHANGED when the program wrote
	// since this look (pressQueued), and a paste too where tmux keeps no count of
	// the output (clearLine).
	guardOutput bool
	// pane is the tmux pane the look read; empty for a native session.
	pane string
	// scrolled is how many rows have left the top of the screen: a tmux pane's history, or
	// what the session engine counted, 0 from one that does not say.
	scrolled int
	// shellPID is the session's first process.
	shellPID int
	// key names the terminal for the observer (activity.NativeKey, TmuxKey).
	key string
	// aiPID is the AI CLI in front that the session's shell started
	// (activity.Pass.FrontAI); 0 when there is none or it cannot be told.
	aiPID int
	// front is the processes of the terminal's foreground group when an AI CLI
	// is among them (activity.Pass.FrontGroup), whichever of them a hook names;
	// nil when none is, or it cannot be told.
	front []int
	// aiBefore is the same, by a process check made before the look read the
	// screen: an ordered look's own (orderedTarget), or the later check of the
	// look before it (startLook). A CLI that came to the front while the screen
	// was read shows in aiPID only. Only a start that may answer a start question
	// reads it.
	aiBefore int
	// ownAI is the session's first process when that is the AI CLI in front
	// (activity.Pass.OwnAI), which aiPID and aiBefore never name; 0 otherwise.
	// Only prepareReminder reads it: a start question is never answered by it.
	ownAI int
	// bypassWarningAccepted says a start pressed accept on the CLI's bypass
	// warning before this look, whatever the look shows; folderTrustAccepted the
	// same for its folder-trust question.
	bypassWarningAccepted, folderTrustAccepted bool
	// folderTrustDeclares is why a start left its folder-trust question to a
	// person: what the question named and what the folder holds
	// (protocol.FolderTrustDeclares); folderTrustWhy says it when those words do
	// not (protocol.FolderTrustWhy).
	folderTrustDeclares []string
	folderTrustWhy      string
	// folderTrustFolder is the folder a start judged for that question, resolved.
	folderTrustFolder string
	// bypassWarningWouldAccept says a start that only judges (a dry run) saw the
	// bypass warning a start with the consent would have accepted.
	bypassWarningWouldAccept bool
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
	reminders *localWaits
	// inlet carries out a dispatch that is not typed (inlet.go); nil has none.
	inlet          inletGiver
	reminderTarget string
	reminderBirth  int64
	// A chat launch needs the CLI's own hooks to run in this terminal.
	chatLaunch bool
	profiles   []activity.Profile
	// verifyFor is how long a submitted prompt has to show that the CLI took it.
	verifyFor time.Duration
	pollEvery time.Duration
	// steadyFor is how long a started CLI's prompt has to stay before it counts
	// as ready.
	steadyFor time.Duration
	// settleFor is how long a started CLI may leave the shell in front before
	// that reads as "it did not start".
	settleFor time.Duration
	// boxFor is how long an idle CLI may show no input box before a prompt is
	// refused (promptBox).
	boxFor time.Duration
	// sightEvery is how often a start that may answer a start question looks
	// until it first sees the CLI it ran in front: that first screen has to be
	// read before the CLI draws its question, and a fast one draws it well
	// within pollEvery (cliSight).
	sightEvery time.Duration
	// keyGap is the pause between two keys: a CLI that reads Escape and the
	// next key together takes them for one Alt-key.
	keyGap time.Duration
	// keysSettle is how long an answer's keys have to leave the question asked
	// before its text goes in (see keys).
	keysSettle time.Duration
	// askHookWait is how long a stop key that left the CLI idle waits for a hook
	// still on its way to say whether the key refused a question, and
	// askHookEvery how often it reads the record meanwhile (refusedAsk).
	askHookWait, askHookEvery time.Duration
	// answerHookWait is how long a closed dialog waits for the hook that says how it was
	// answered (textRow.closed). The CLI stops a hook after 3 s.
	answerHookWait time.Duration
	// observer learns of the prompts a dispatch submits and the interrupts and
	// keys it presses; nil leaves it uninformed.
	observer *activity.Observer
	// mark records in a terminal's tool record that this dispatch is about to
	// write a prompt into it, for the AI profile named; nil records nothing.
	mark func(key, profile string)
	// note takes the run's note of the folder the CLI works in (cwd, or the
	// session's own folder when ""), before the first byte of a start or a
	// prompt; nil when the dispatch did not ask for one (noteFolder). Its error is
	// for a host that could not be asked which folder that is.
	note func(ctx context.Context, cwd string) error
	// pinned is the full path of a CLI that pdmux installed, by its command; "" for one it
	// did not, and nil when nobody can say.
	pinned func(command string) string
	// codexChat is the program that starts a chat's Codex with a server of its own
	// (internal/codexown), "" for none.
	codexChat string
}

// noted takes the folder note when the dispatch asked for one. It goes before
// the first byte, so nothing the run causes is in it.
//
// ⚠ NO PROMPT GOES OUT WITHOUT THE NOTE WHEN THE FOLDER COULD NOT BE ASKED FOR. The run's check
// compares with the note, and without one it cannot tell, after the whole turn. Nothing is typed
// yet, so the server sends the same again (AGENT_BUSY).
func (d dispatcher) noted(ctx context.Context, cwd string) error {
	if d.note == nil {
		return nil
	}
	if err := d.note(ctx, cwd); err != nil {
		_, message := codeOf(err)
		return refuse("AGENT_BUSY", "The session's folder could not be read (%s); nothing was typed", message)
	}
	return nil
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
	return dispatcher{profiles: profiles, verifyFor: 3 * time.Second, pollEvery: 250 * time.Millisecond, steadyFor: 2 * time.Second, settleFor: 5 * time.Second, boxFor: time.Second, sightEvery: 20 * time.Millisecond, keyGap: 80 * time.Millisecond, keysSettle: 300 * time.Millisecond, askHookWait: 500 * time.Millisecond, askHookEvery: 20 * time.Millisecond, answerHookWait: 3 * time.Second}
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

// lookFor looks at the session and says whether it is ready.
func lookFor(target dispatchTarget, ready func(dispatchLook) error) func(context.Context) (dispatchLook, error) {
	return func(ctx context.Context) (dispatchLook, error) {
		seen, err := target.look(ctx)
		if err != nil {
			return seen, err
		}
		return seen, ready(seen)
	}
}

// paste writes text against a fresh look, looking again when only the program's
// output moved (a status line that redrew), up to three times; again looks and
// says whether the session is still ready for the text.
func (d dispatcher) paste(ctx context.Context, target dispatchTarget, seen dispatchLook, text string, again func(context.Context) (dispatchLook, error)) (dispatchLook, error) {
	for attempt := 0; ; attempt++ {
		err := target.write(ctx, seen, text, true, true)
		if err == nil || err.Error() != "SEND_OUTPUT_CHANGED" || attempt == 2 {
			return seen, err
		}
		if seen, err = again(ctx); err != nil {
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

// promptBox looks at the session until the AI CLI in it is idle and shows its own
// input box, empty, for a text to go into (activity.BoxShown, textInBox). A CLI
// whose box cannot be told is taken at its state.
//
// ⚠ IDLE ALONE IS NOT THE BOX. A menu a person opened in the CLI stands in its
// place and reads idle, and a text pasted then goes to the menu. A redraw can be
// read halfway, so the box has boxFor to show before the prompt is refused.
func (d dispatcher) promptBox(ctx context.Context, target dispatchTarget) (dispatchLook, error) {
	deadline := time.Now().Add(d.boxFor)
	for {
		seen, err := target.look(ctx)
		if err != nil {
			return seen, err
		}
		if err := readyForPrompt(seen); err != nil {
			return seen, err
		}
		profile, _ := d.profile(seen.profile())
		shown, known := activity.BoxShown(profile, seen.screen)
		if !known {
			return seen, nil
		}
		why := "The CLI shows no input box to type into (a menu may be open in it); nothing was typed"
		if shown {
			if why = textInBox(ctx, profile, seen); why == "" {
				return seen, nil
			}
		}
		if !time.Now().Before(deadline) {
			return seen, refuse("NOT_READY", "%s", why)
		}
		if err := d.wait(ctx, d.pollEvery); err != nil {
			return seen, err
		}
	}
}

// textInBox is why nothing may be typed into the input box seen shows: a
// person's text stands in it, with the cursor moved back to its start (the Home
// key, or Codex after a command it does not know). "" when the box is empty,
// shows the CLI's own hint, or the two cannot be told apart.
//
// ⚠ THE SCREEN'S TEXT DOES NOT SAY WHOSE IT IS, only how it is drawn does
// (activity.OnlyHint), so those rows are read here, right before the text goes
// in, and not on each heartbeat. Rows that could not be read are not an empty box.
func textInBox(ctx context.Context, profile activity.Profile, seen dispatchLook) string {
	if seen.drawn == nil || !activity.BoxText(profile, seen.screen) {
		return ""
	}
	rows, err := seen.drawn(ctx)
	if err != nil {
		return "The agent could not read how the text in the CLI's input box is drawn; nothing was typed"
	}
	if hint, told := activity.OnlyHint(profile, seen.screen, rows); told && !hint {
		return "A text is in the CLI's input box already; nothing was typed"
	}
	return ""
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
	box := func(ctx context.Context) (dispatchLook, error) { return d.promptBox(ctx, target) }
	seen, err := box(ctx)
	if err != nil {
		return seen, err
	}
	launch, _ := d.launch(seen.profile())
	if strings.Contains(text, "\n") && !seen.paste && (launch == nil || !launch.Paste) {
		return seen, refuse("SEND_MULTILINE_UNMARKED", "The program would read each line as a prompt of its own")
	}
	// From the paste to the end of its confirmation, a prompt the hooks report
	// is this one, not a person's.
	defer d.ownPrompt(seen)()
	if err := d.noted(ctx, ""); err != nil {
		return seen, err
	}
	if seen.profile() == "codex" && strings.HasPrefix(text, "!") {
		// Codex takes a pasted `!` at the start for its shell mode, also in `!important`, and with a
		// blank before it for a text (0.180.0, 2026-12-26).
		text = " " + text
	}
	text, delivered := d.prepareReminder(seen, text, submit)
	d.marked(seen, seen.profile())
	if d.observer != nil && seen.key != "" {
		d.observer.NoteSent(seen.key, text)
	}
	if seen, err = d.paste(ctx, target, seen, text, box); err != nil {
		return seen, err
	}
	if seen, err = d.drafted(ctx, target, text); err != nil || !submit {
		return seen, err
	}
	if err := d.offBackslash(ctx, target, seen, text); err != nil {
		return seen, err
	}
	now, err := d.submit(ctx, target, seen, text, launch)
	if err == nil && delivered != nil {
		delivered()
	}
	return now, err
}

// tookPrompt says the CLI shows that no text waits in its input box: it works, it asks, or
// the box is empty.
func (d dispatcher) tookPrompt(seen dispatchLook) bool {
	if state := seen.state(); state == activity.StateBusy || state == activity.StateWaiting {
		return true
	}
	profile, _ := d.profile(seen.profile())
	shown, _ := activity.BoxShown(profile, seen.screen)
	return shown
}

// draftShown says the screen shows a text in the CLI's input box.
//
// ⚠ THE STATE ALONE DOES NOT SAY SO. While the CLI's hooks say that a turn runs, a draft
// reads busy, and a hook of a subagent can come between a paste and its Enter: the text
// still waits in the box then, and "busy" would read as a prompt the CLI took.
func (d dispatcher) draftShown(seen dispatchLook) bool {
	if seen.state() != activity.StateBusy {
		return seen.state() == activity.StateDraft
	}
	profile, ok := d.profile(seen.profile())
	return ok && d.observer.DraftShown(seen.key, profile, seen.screen)
}

// pastedShown says that the input box holds text, which a dispatch pasted, so that an Enter
// may go in.
//
// ⚠ A CLI STARTS TURNS BY ITSELF, as when a command it ran in the background ends, and one that
// begins right after a paste leaves the text in the box. The screen of a turn reads busy whatever
// stands there, so the text was taken for one that never showed, and it blocked every later
// prompt (Claude Code 2.1.358, 2027-01-01: 12 of 26 tries around that moment). An Enter in a turn
// queues the text.
//
// ⚠ A PERSON CAN TYPE THERE AS WELL, before the paste is drawn or behind it. Every character that
// shows has to be this text's. Only where the CLI draws it as something else, a folded paste above
// all (activity.BoxMayBeText), or its box cannot be read, is a draft of an idle CLI taken for it.
func (d dispatcher) pastedShown(seen dispatchLook, text string) bool {
	if shellBox(seen) {
		return false
	}
	profile, _ := d.profile(seen.profile())
	match := activity.MatchBox(profile, seen.screen, text)
	switch seen.state() {
	case activity.StateDraft:
		return match != activity.BoxIsOther
	case activity.StateBusy:
		return match == activity.BoxIsText
	}
	return false
}

// shellBox says that Codex's input box is in shell mode, where Enter runs what stands in it as
// a command: the box's own row starts with `!` at column 0, and the rows under it that hold the
// cursor are indented or blank. A text that landed there is never confirmed, so no Enter follows.
func shellBox(seen dispatchLook) bool {
	if seen.profile() != "codex" {
		return false
	}
	for y := min(seen.screen.CursorY, len(seen.screen.Lines)-1); y >= 0; y-- {
		if row := seen.screen.Lines[y]; row != "" && !strings.HasPrefix(row, " ") {
			return strings.HasPrefix(row, "!")
		}
	}
	return false
}

// drafted waits until the pasted text shows in the input box.
//
// ⚠ AN EMPTY BOX RIGHT AFTER A PASTE IS NOT "TAKEN". Measured with Claude Code
// 2.1.340: the screen read the moment the paste was written still showed the
// empty prompt, and a few hundred milliseconds later the two lines were there.
// Without this wait, an Enter swallowed before the CLI drew the paste would read
// as a prompt it took, because the box looks the same either way.
//
// A box that shows another text than this one is waited for as an empty one is: the CLI may
// have drawn half the paste. So is one of a CLI that began to work: the turn is not this text's,
// which was not submitted, and the text shows under it a moment later (pastedShown).
func (d dispatcher) drafted(ctx context.Context, target dispatchTarget, text string) (dispatchLook, error) {
	deadline := time.Now().Add(d.verifyFor)
	if err := d.wait(ctx, d.pollEvery); err != nil {
		return dispatchLook{}, err
	}
	return d.showing(ctx, target, text, deadline)
}

// showing looks until the input box holds text (pastedShown), at the latest until deadline.
func (d dispatcher) showing(ctx context.Context, target dispatchTarget, text string, deadline time.Time) (dispatchLook, error) {
	for {
		seen, err := target.look(ctx)
		if err != nil {
			return seen, err
		}
		if d.pastedShown(seen, text) {
			return seen, nil
		}
		switch seen.state() {
		case activity.StateIdle, activity.StateDraft, activity.StateBusy:
		default:
			// Nothing was submitted, so the CLI moved on its own, and an Enter could answer what it
			// asks: leave it be.
			return seen, refuse("PASTE_UNCONFIRMED", "The session became %s before the text was submitted; Enter was not pressed", seen.state())
		}
		if time.Now().After(deadline) {
			return seen, refuse("PASTE_UNCONFIRMED", "The input box does not show the text, or not only the text; Enter was not pressed")
		}
		if err := d.wait(ctx, d.pollEvery); err != nil {
			return seen, err
		}
	}
}

// afterEnter says of now, a look after the Enter pressed at seen, whether text still waits in
// the input box (held), and whether the CLI took it (taken). Neither: the screen does not say.
//
// ⚠ A TEXT IN THE BOX IS NOT THIS TEXT. A person types on at an Enter the CLI dropped, or
// types the next prompt once it took this one, and a second Enter would submit their half a
// line. The box has to show what it showed before the Enter, or the text as it was sent.
//
// ⚠ NOR DOES A TURN SAY THAT THE CLI TOOK IT while another text stands in the box: the turn can
// be one the CLI began by itself. Neither is said then, also when a person types the next prompt.
//
// ⚠ WHERE ONLY THE END OF THE TEXT SHOWED, NOT SEEING IT ANY MORE PROVES NOTHING: a box
// drawn otherwise still has the text in it. There the prompt is taken once the CLI shows that
// no text waits (tookPrompt).
func (d dispatcher) afterEnter(seen, now dispatchLook, text string) (held, taken bool) {
	profile, _ := d.profile(now.profile())
	shown, match := d.draftShown(now), activity.MatchBox(profile, now.screen, text)
	was, is := activity.DraftText(profile, seen.screen), activity.DraftText(profile, now.screen)
	if state := now.state(); state == activity.StateBusy || state == activity.StateDraft {
		asBefore := state == activity.StateDraft && is == was && !activity.HiddenAbove(now.screen)
		if match == activity.BoxIsText || asBefore {
			return true, false
		}
		if match != activity.BoxUnclear {
			return false, false
		}
	}
	if !shown && !activity.HiddenAbove(seen.screen) {
		// Busy, asking something, or back at an empty prompt: the CLI read it.
		return false, true
	}
	typedOn := shown && was != "" && strings.HasPrefix(is, was)
	return false, d.tookPrompt(now) && !typedOn
}

// submit presses Enter and waits for the CLI to take the prompt. Enter is pressed
// a second time only while the drafted text still shows: a CLI that is busy with
// the prompt would read that Enter as an answer to whatever it asks next.
//
// ⚠ THE BOX IS LOOKED AT ONCE MORE RIGHT BEFORE THE FIRST ENTER, as far as anything came between.
// A turn that began by itself can ask for a permission within EnterDelay, and the Enter would
// give it; a person can type behind the text as well.
func (d dispatcher) submit(ctx context.Context, target dispatchTarget, seen dispatchLook, text string, launch *activity.Launch) (dispatchLook, error) {
	if launch != nil && launch.EnterDelay > 0 {
		if err := d.wait(ctx, launch.EnterDelay); err != nil {
			return seen, err
		}
	}
	if launch != nil && launch.EnterDelay > 0 || breaksLine(seen, text) {
		now, err := d.showing(ctx, target, text, time.Now().Add(d.boxFor))
		if err != nil {
			return now, err
		}
		// The write still refuses whatever a person typed since seen.
		seen.screen = now.screen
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
			held, taken := d.afterEnter(seen, now, text)
			if taken {
				return now, nil
			}
			if time.Now().After(deadline) {
				if !held {
					return now, refuse("SUBMIT_UNCONFIRMED", "The screen does not say whether the CLI took the prompt")
				}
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
// waits until the state or the question changed, or until the text is in a row of
// a question that stays open (textRow). A question that closed with another answer than
// the text is no success (textRow.closed).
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
	return d.keysAsked(ctx, target, keys, text, submit, program, "")
}

// notOwnMenu refuses a menu a person opened in the CLI, which waits like a question
// (activity.OwnMenu): as one that changed for an answer that names its ask, and
// as none for keys that name nothing.
//
// ⚠ THE ASK'S ID DOES NOT SAY SO. The hooks' record keeps a permission question a
// person has answered until its tool ends, and a person can open a menu meanwhile:
// the look then holds the menu with that ask's id.
func (d dispatcher) notOwnMenu(look dispatchLook, askID string) error {
	profile, ok := d.profile(look.profile())
	if !ok || !activity.OwnMenu(profile, look.screen) {
		return nil
	}
	code := "NOT_WAITING"
	if askID != "" {
		code = "ASK_CHANGED"
	}
	return refuse(code, "A menu is open in the CLI, not a question; nothing was pressed")
}

// keysAsked is keys that, with an ask's id, presses nothing unless that ask is
// still the open one, and types no text into another ask either.
func (d dispatcher) keysAsked(ctx context.Context, target dispatchTarget, keys []string, text string, submit bool, program, askID string) (dispatchLook, error) {
	entered := &enteredTarget{dispatchTarget: target}
	seen, err := d.keysInto(ctx, entered, keys, text, submit, program, askID)
	return seen, entered.half(err, "KEYS_TEXT_UNWRITTEN", "KEYS_NO_EFFECT")
}

func (d dispatcher) keysInto(ctx context.Context, target dispatchTarget, keys []string, text string, submit bool, program, askID string) (dispatchLook, error) {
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
		if err := askStill(look, askID); err != nil {
			return err
		}
		return d.notOwnMenu(look, askID)
	}
	if err := waiting(seen); err != nil {
		return seen, err
	}
	if askID != "" {
		if err := d.personSees(seen); err != nil {
			return seen, err
		}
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
	var row *textRow
	if text != "" {
		if len(keys) > 0 {
			if seen, err = d.settle(ctx, target, seen, before); err != nil {
				return seen, err
			}
		}
		defer d.ownPrompt(seen)()
		if submit {
			row = d.textRow(seen, text)
		}
		if seen, err = d.paste(ctx, target, seen, text, lookFor(target, waiting)); err != nil {
			return seen, err
		}
		if submit {
			if launch != nil && launch.EnterDelay > 0 {
				if err := d.wait(ctx, launch.EnterDelay); err != nil {
					return seen, err
				}
			}
			if err := d.enterRow(ctx, target, seen, text, row); err != nil {
				return seen, err
			}
		}
	}
	for {
		now, err := d.lookAgain(ctx, target)
		if outOfTime(err) {
			return seen, refuse("KEYS_NO_EFFECT", "The agent could not confirm the answer before the deadline")
		}
		if err != nil {
			return now, err
		}
		seen = now
		if askSignature(now) != before {
			return row.closed(ctx, d, target, now)
		}
		if row.in(now) {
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
// CLI is idle. An idle CLI has no turn to stop and gets nothing. With busyOnly, nor
// does one that asks something: the key would refuse what it asks.
//
// ⚠ WITH busyOnly THE KEY CAN STILL REFUSE A QUESTION. One that opens between the
// look and the key is refused by it, and the CLI is idle again a tenth of a second
// later (Claude Code 2.1.351: 4 of 91 tries). Where the CLI's hook reported a
// question in that span, the answer says so (QUESTION_REFUSED), so the caller
// does not carry on as if nothing was asked; see refusedAsk.
func (d dispatcher) interrupt(ctx context.Context, target dispatchTarget, program string, busyOnly bool) (dispatchLook, error) {
	lookedAt := time.Now()
	seen, err := target.look(ctx)
	if err != nil {
		return seen, err
	}
	before := seen
	if err := aiInFront(seen, program, "NOT_AI_CLI"); err != nil {
		return seen, err
	}
	switch seen.state() {
	case activity.StateIdle, activity.StateDraft:
		return seen, nil
	case activity.StateBusy:
	case activity.StateWaiting:
		if busyOnly {
			return seen, refuse("NOT_READY", "The CLI asks something; no key was pressed")
		}
	default:
		return seen, refuse("NOT_READY", "The session is %s; there is no turn this agent can tell to stop", seen.state())
	}
	pressedAt := time.Now()
	if err := target.press(ctx, seen, d.interruptKey(seen.profile())); err != nil {
		return seen, err
	}
	if d.observer != nil && seen.key != "" {
		d.observer.NoteInterrupt(seen.key)
	}
	for {
		err := d.wait(ctx, d.pollEvery)
		lookAt := time.Now()
		var now dispatchLook
		if err == nil {
			now, err = target.look(ctx)
		}
		if outOfTime(err) {
			return seen, refuse("INTERRUPT_NO_EFFECT", "The CLI did not stop in time")
		}
		if err != nil {
			return now, err
		}
		seen = now
		switch now.state() {
		case activity.StateIdle, activity.StateDraft:
			now = d.sentInBox(now)
			if busyOnly {
				return now, d.refusedAsk(ctx, before, now, lookedAt, pressedAt, lookAt)
			}
			return now, nil
		}
	}
}

// askLead is how much earlier than the look before the key a question's hook may
// have come and still count as one that look did not show: the hook and the
// screen are written apart, and either can come first.
const askLead = time.Second

// refusedAsk is the answer of a busyOnly interrupt whose key (pressed) a turn
// under way took and that left the CLI idle: nil, unless the CLI's hook reported a
// question from askLead before the look before the key (looked) up to the look
// that saw the CLI idle (idleLook), still open or closed by the key
// (Observer.AskReported). A question reported after that look began may have
// opened once the CLI was idle, and the caller sees it on its own next look.
//
// ⚠ THE HOOK CAN COME AFTER THE IDLE LOOK. The CLI runs its hooks as programs
// and draws its screen on its own; either can come first. Until the record
// speaks of an event after the key, refusedAsk reads it again for up to
// askHookWait, counted from when the idle look is done: a slow look leaves the
// whole wait. A dispatch whose time runs out meanwhile answers that error,
// never ok: a refusal it could not rule out is a person's to judge.
//
// Only the record of the CLI the idle look saw in front counts (idle.front, any
// of its processes): an earlier CLI in the same terminal may have left its
// question there. ⚠ WHEN NO CLI COULD BE TOLD IN FRONT, ANY RECORD COUNTS: a
// question nobody can place is taken as refused, so the caller types nothing.
//
// The tool the question was about ends the message, in parentheses, when the
// hook named one in plain characters: the server keeps it with the step.
func (d dispatcher) refusedAsk(ctx context.Context, before, idle dispatchLook, looked, pressed, idleLook time.Time) error {
	if d.observer == nil || before.state() != activity.StateBusy {
		return nil
	}
	pids := idle.front
	if idle.aiPID > 0 && !slices.Contains(pids, idle.aiPID) {
		pids = append(slices.Clone(pids), idle.aiPID)
	}
	deadline := time.Now().Add(d.askHookWait)
	for {
		tool, asked, settled := d.observer.AskReported(before.key, pids, looked.Add(-askLead), pressed, idleLook)
		if asked {
			if plainTool(tool) {
				return refuse("QUESTION_REFUSED", "The stop key refused a question that opened as it was pressed (%s)", tool)
			}
			return refuse("QUESTION_REFUSED", "The stop key refused a question that opened as it was pressed")
		}
		if settled || !time.Now().Before(deadline) {
			return nil
		}
		if err := d.wait(ctx, d.askHookEvery); err != nil {
			return err
		}
	}
}

// sentInBox is the look after a stop key with what the agent can say of a draft
// in it: whether the input box holds exactly the last text a dispatch typed into
// the terminal (activity.BoxHolds), as `draftIsLastSent` on its activity. The
// look is returned as it was when it is not a draft or no text is remembered.
func (d dispatcher) sentInBox(look dispatchLook) dispatchLook {
	if look.state() != activity.StateDraft || d.observer == nil || look.key == "" || look.activity == nil {
		return look
	}
	text := d.observer.SentText(look.key)
	profile, ok := d.profile(look.profile())
	if text == "" || !ok {
		return look
	}
	same := activity.BoxHolds(profile, look.screen, text)
	judged := *look.activity
	judged.DraftIsLastSent = &same
	look.activity = &judged
	return look
}

// profile is the AI profile id names.
func (d dispatcher) profile(id string) (activity.Profile, bool) {
	for _, profile := range d.profiles {
		if profile.ID == id {
			return profile, true
		}
	}
	return activity.Profile{}, false
}

// plainTool says whether a tool name can go into a message as it is: 1 to 64
// letters, digits, '_', '-', '.' or ':'.
func plainTool(tool string) bool {
	if tool == "" || len(tool) > 64 {
		return false
	}
	for _, r := range tool {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' || r == '.' || r == ':') {
			return false
		}
	}
	return true
}

// start empties the shell's line (clearLine), types a CLI's command line into it and
// waits until the CLI asks for a prompt.
//
// With the consent, in a mode that asks before nothing, it answers the CLI's own
// first-time warning about that mode and its question about trusting the folder
// cwd names (acceptDialog) when the profile's BypassWarning or FolderTrust
// matches the screen whole, the question naming that folder. Any other question,
// or one after those, answers START_WAITING as before: a person decides.
// orderedTarget is a target that can also check the processes before it reads
// the screen (dispatchLook.aiBefore). That costs one more read of the process
// table, so only a start that may answer a start question does it, and only
// until it has seen its CLI (startLook).
type orderedTarget interface {
	lookOrdered(ctx context.Context) (dispatchLook, error)
}

// startLook is a look of a start. While first (a start that may answer a start
// question and has not seen its CLI yet) it is an ordered look; a target that
// has none reports aiBefore itself. After that, prior, the process check the look
// before made after it read its own screen, stands for it: it came before this
// look read the screen, and costs no read of its own.
func startLook(ctx context.Context, target dispatchTarget, first bool, prior int) (dispatchLook, error) {
	if first {
		if ordered, ok := target.(orderedTarget); ok {
			return ordered.lookOrdered(ctx)
		}
		return target.look(ctx)
	}
	now, err := target.look(ctx)
	now.aiBefore = prior
	return now, err
}

func (d dispatcher) start(ctx context.Context, target dispatchTarget, program, model, effort, mode, cwd string, consent startConsent) (dispatchLook, error) {
	launch, ok := d.launch(program)
	if !ok {
		return dispatchLook{}, refuse("PROGRAM_NOT_STARTABLE", "This agent does not know how to start %q", program)
	}
	argv, err := launch.Argv(model, effort, mode)
	if err != nil {
		return dispatchLook{}, err
	}
	if d.pinned != nil {
		// By its full path: what the shell's PATH has under the name may be a person's own.
		if path := d.pinned(argv[0]); path != "" {
			argv[0] = path
		}
	}
	// Codex's shared background server inherits the first terminal's environment
	// for every session. Only a dedicated process can identify this chat safely.
	// With one of its own it also takes a message at once while it is idle.
	if d.chatLaunch && program == "codex" {
		if d.codexChat != "" {
			argv = append([]string{d.codexChat, codexown.RunCommand}, argv...)
		} else {
			argv = append(argv, "--no-daemon")
		}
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
	if err := d.noted(ctx, cwd); err != nil {
		return seen, err
	}
	d.marked(seen, program)
	// ⚠ AN EMPTY SHELL IS NOT AN EMPTY LINE. The processes say that nothing runs, not
	// that nobody left half a command at the prompt: `rm -rf x ` there and this line
	// ran as one command. The look the line is cleared by is the one it is typed under.
	if seen, err = target.clear(ctx); err != nil {
		return seen, err
	}
	if seen, err = d.paste(ctx, target, seen, line, target.clear); err != nil {
		return seen, err
	}
	// The shell's rows stay above an inline CLI: they are not the CLI's screen.
	if d.observer != nil {
		d.observer.Launching(seen.key, seen.screen, line)
	}
	// The rows on the screen when Enter went in, the command line last: rows
	// below them on the CLI's first screen came after (sightOf).
	typed := seen.screen.Lines[:min(max(seen.screen.CursorY+1, 0), len(seen.screen.Lines))]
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
	// judged is what the start found about the folder-trust question, once it
	// showed (trustLeft): the folder it pressed accept for, or why it left it.
	var judged trustVerdict
	if trust != nil {
		trust.last = func(lines []string) string {
			judged, _ = trustLeft(trust.dialog, lines, cwd)
			return judged.reason
		}
	}
	// wouldAnswerTrust and wouldAcceptWarning say what a start that only judges
	// found a start with the consent would answer (judgeDialog).
	var wouldAnswerTrust, wouldAcceptWarning bool
	// cli is the CLI this start ran, as the first look that showed it in front
	// saw it; a start question is read only from its own screen (cliSight).
	var cli *cliSight
	finish := func(look dispatchLook, err error) (dispatchLook, error) {
		look.folderTrustAccepted = trust != nil && trust.accepted
		if judged.reason != "" {
			look.folderTrustDeclares, look.folderTrustWhy = judged.words, judged.why
		}
		// The folder goes in the result only with what was decided about it: accepted,
		// left with a reason, or judged one a start would answer. A question the start
		// left for another reason (a wording it does not take, another folder) names none.
		if (trust != nil && trust.accepted) || judged.reason != "" || wouldAnswerTrust {
			look.folderTrustFolder = judged.folder
		}
		look.bypassWarningAccepted = warning != nil && warning.accepted
		look.bypassWarningWouldAccept = wouldAcceptWarning
		return look, err
	}
	consented := trust != nil || warning != nil
	// prior is the process check of the look before; none made before Enter
	// can have seen the CLI.
	prior := 0
	began := time.Now()
	var idleSince time.Time
	for {
		every := d.pollEvery
		if cli == nil && consented && time.Since(began) < d.settleFor {
			every = d.sightEvery
		}
		err := d.wait(ctx, every)
		var now dispatchLook
		if err == nil {
			now, err = startLook(ctx, target, cli == nil && consented, prior)
		}
		if outOfTime(err) {
			return finish(seen, refuse("START_TIMEOUT", "%s did not become ready in time", program))
		}
		if err != nil {
			return finish(now, err)
		}
		seen, prior = now, now.aiPID
		if now.state() != activity.StateIdle {
			idleSince = time.Time{}
		}
		if now.profile() == program {
			if cli == nil {
				// The CLI came to the front while this look read the screen, which may
				// hold none of what its shell printed first: look again at once.
				if consented && now.aiBefore != now.aiPID {
					continue
				}
				cli = sightOf(now, typed, trust, warning)
			}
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
				// ⚠ ONLY A FOLDER THAT DECLARES NOTHING. Trusting a folder loads what
				// it declares: settings whose hooks run commands, plugins they enable,
				// MCP servers. The profile's text is the plain question alone, so a
				// wording that names anything is never accepted; and the CLI's wording
				// is not relied on, as a newer one may say it differently: before any
				// key, the folder and its parents are looked in (folderFiles).
				lines := now.screen.Lines
				if trust != nil || warning != nil {
					own, why := cli.own(now)
					if why != "" {
						return finish(now, refuse("START_WAITING", "%s started and is asking something first (%s)", program, why))
					}
					lines = own
				}
				if trust != nil && !trust.accepted {
					if verdict, shown := trustLeft(trust.dialog, lines, cwd); shown {
						judged = verdict
						if verdict.reason != "" {
							return finish(now, refuse("START_WAITING", "%s started and is asking something first (a %s: %s)", program, trust.what, verdict.reason))
						}
					}
				}
				// Claude Code 2.1.346 asks about the folder first and warns about the
				// mode after; either may come alone, and the order is not relied on.
				step := shownDialog(lines, trust, warning)
				// ⚠ A START THAT JUDGES PRESSES NOTHING. Both answers stay on the host
				// for good, so a dry run says what a real start would do here and leaves
				// the question for a person.
				if consent.judge {
					return finish(now, judgeDialog(lines, step, trust, &wouldAnswerTrust, &wouldAcceptWarning, program))
				}
				if step != nil && !step.accepted {
					answered, err := d.acceptDialog(ctx, target, now, lines, cli, step, program)
					if err != nil {
						return finish(answered, err)
					}
					step.accepted, step.acceptedAt, seen, prior = true, time.Now(), answered, answered.aiPID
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

// judgeDialog is how a start that only judges ends at a question the screen
// shows: START_WAITING, saying what a start with the consent would have done.
// The folder-trust question reached here passed trustLeft, so a real start
// would answer it once the folder it names is the one this start named
// (step.check); the bypass warning matched the profile whole.
func judgeDialog(lines []string, step, trust *startDialog, wouldAnswerTrust, wouldAcceptWarning *bool, program string) error {
	if step == nil {
		return refuse("START_WAITING", "%s started and is asking something first", program)
	}
	if step.check != nil {
		if match, ok := step.dialog.Match(lines); ok {
			if why := step.check(match); why != "" {
				return refuse("START_WAITING", "%s started and is asking something first (a %s: %s)", program, step.what, why)
			}
		}
	}
	if step == trust {
		*wouldAnswerTrust = true
	} else {
		*wouldAcceptWarning = true
	}
	return refuse("START_WAITING", "%s started and is asking something first (a %s: a start with the consent would answer it; this one only judges, so a person answers it)", program, step.what)
}

// startConsent is what a start may answer for its caller's owner: the CLI's
// warning about a mode that asks before nothing, and its question about trusting
// the folder the start named. The server sets both only for a workflow whose
// owner allowed such a mode (allowBypass).
type startConsent struct {
	bypassWarning, folderTrust bool
	// judge has the start judge both questions as a start with both consents
	// would, and press nothing: a dry run's start (judgeStartQuestions).
	judge bool
}

// startConsentOf is what a start dispatch lets the agent answer. A start that
// judges is given both consents to judge with, and presses nothing.
func startConsentOf(command protocol.AgentDispatch) startConsent {
	if command.JudgeStartQuestions {
		return startConsent{bypassWarning: true, folderTrust: true, judge: true}
	}
	return startConsent{bypassWarning: command.AcceptBypassWarning, folderTrust: command.AcceptFolderTrust}
}

// cliSight is the CLI a start ran, as the first look that showed it in front
// saw it: its process, the rows above the cursor then, and whether a start
// question was already on screen.
//
// ⚠ A QUESTION IS READ ONLY FROM THE CLI'S OWN SCREEN. What the shell printed
// before the CLI came to the front stays above the CLI's first draw: the
// shell's old output, the command line, and anything the shell ran first, such
// as a profile or a cd hook printing a file, which can hold the question word
// for word. Measured in review (Claude Code 2.1.346): a cd hook that printed a
// file holding the plain question made a start press Down twice before the CLI
// drew anything. So the rows above the cursor at that first look are never
// read as the CLI's, a question already on screen then is left to a person
// (nothing tells it from one the shell printed; the CLI took 0.5 s or more to
// draw its first question, two looks), and every look before a key must show
// the same process in front, run from the session's shell (FrontAI).
//
// ⚠ THAT FIRST LOOK IS ONE WHOSE SCREEN WAS READ AFTER A PROCESS CHECK HAD
// SHOWN THE CLI IN FRONT (aiBefore), AND IT COMES SOON (sightEvery). A start
// looked every pollEvery, while Claude Code 2.1.347 drew its bypass warning
// sooner after its start than that: three starts in four of a real run met the
// warning at that first look and left it to a person.
//
// ⚠ AND A PIECE OF A QUESTION ON THAT SCREEN COUNTS AS THE QUESTION. The shell
// has run the CLI by then, but what it wrote before may not all be drawn yet
// (tmux draws a pane's output on its own time), so the rest of a question it
// printed could come with the next look. Any row of a dialog's frame or text
// below the command line on that first screen leaves the question to a person
// (Dialog.Shows), and every look after it must show the same process in front
// both before and after it read the screen. A CLI that draws its question
// before that look still waits for a person.
type cliSight struct {
	pid    int
	before []string
	asked  bool
}

// sightOf is the CLI as look first shows it in front: the rows above the
// cursor, blank rows at their end dropped, and whether any of steps' dialogs
// is framed on the screen, or shows a row of it below typed, the rows that
// were there when Enter went in.
func sightOf(look dispatchLook, typed []string, steps ...*startDialog) *cliSight {
	lines := look.screen.Lines
	rows := len(lines)
	if y := look.screen.CursorY; y >= 0 && y < rows {
		rows = y
	}
	for rows > 0 && strings.TrimSpace(lines[rows-1]) == "" {
		rows--
	}
	sight := &cliSight{pid: look.aiPID, before: slices.Clone(lines[:rows])}
	for _, step := range steps {
		if step == nil {
			continue
		}
		if _, framed := step.dialog.Declared(lines); framed {
			sight.asked = true
		}
		for _, row := range lines[beforeRows(typed, lines):] {
			if step.dialog.Shows(row) {
				sight.asked = true
			}
		}
	}
	return sight
}

// own is look's screen with the rows left from before the CLI's first draw
// blanked, or why a question on it is not the CLI's to be answered.
func (c *cliSight) own(look dispatchLook) ([]string, string) {
	switch {
	case c.asked:
		return nil, "the question was already on the screen when the CLI came to the front, and nothing tells it from text the shell printed"
	case look.aiPID == 0 || look.aiPID != c.pid || look.aiBefore != c.pid:
		return nil, "the program in front is not the CLI this start ran from the session's shell"
	}
	lines := slices.Clone(look.screen.Lines)
	for i := range beforeRows(c.before, lines) {
		lines[i] = ""
	}
	return lines, ""
}

// beforeRows is how many rows at the top of lines are rows of before, in
// order: the CLI's output scrolls them up, and a row it draws over ends them.
// The longest such run, from any row of before, is taken.
func beforeRows(before, lines []string) int {
	most := 0
	for from := range before {
		run := 0
		for run < len(lines) && from+run < len(before) && lines[run] == before[from+run] {
			run++
		}
		most = max(most, run)
	}
	return most
}

// startDialog is a dialog a start may answer, and whether it did.
type startDialog struct {
	dialog *activity.Dialog
	what   string
	// check says why a matched dialog must not be answered, or "".
	check func(activity.DialogMatch) string
	// last looks once more at what the dialog is about, right before Enter, and
	// says why it must not be answered, or "".
	last       func(lines []string) string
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

// trustVerdict is what a start found before it answers the folder-trust
// question: the folder, and why it leaves the question to a person, if it does.
type trustVerdict struct {
	// folder is the folder the question would trust, every link resolved, as
	// the result reports it (protocol.DispatchResult.FolderTrustFolder); "" when
	// it cannot be resolved or reported.
	folder string
	// words are protocol.FolderTrustDeclares words: what the question named and
	// what the folder, a folder above it or a folder below it holds.
	words []string
	// why is a protocol.FolderTrustWhy word, when the words alone do not say it.
	why string
	// reason says in English why the start leaves the question to a person; ""
	// when it may answer.
	reason string
}

// trustLeft judges the folder-trust question the screen shows, before any key.
// ok is false when the screen does not show that question.
//
// ⚠ TRUSTING A FOLDER TRUSTS EVERYTHING THAT WILL EVER BE BELOW IT, FOR GOOD,
// on that host account: a later start in a folder below asks nothing and loads
// what that folder declares. So a start answers only for a folder that is not
// the home folder or above it, that holds nothing the CLI loads in it, in a
// folder above it (folderFiles) or in a folder below it (lookBelow), and that
// no other user can change, nor any folder below it (folderShared). A look
// that cannot finish leaves the question to a person too.
func trustLeft(dialog *activity.Dialog, lines []string, cwd string) (trustVerdict, bool) {
	named, ok := dialog.Declared(lines)
	if !ok {
		return trustVerdict{}, false
	}
	folder, err := namedFolder(cwd)
	if err != nil {
		// folderNamed refuses it before any key, with its own reason.
		return trustVerdict{}, true
	}
	home, err := resolvedHome()
	if err != nil {
		return trustVerdict{why: protocol.FolderTrustWhyUnlooked, reason: "the home folder could not be resolved"}, true
	}
	if !reportableFolder(folder) {
		return trustVerdict{reason: "the folder's name cannot be put in the record"}, true
	}
	verdict := trustVerdict{folder: folder}
	// The CLI words its question about the home folder differently, and that
	// wording is not relied on: the home folder and every folder above it wait.
	if folder == home || folder == filepath.Dir(folder) || strings.HasPrefix(home, folder+string(filepath.Separator)) {
		verdict.why, verdict.reason = protocol.FolderTrustWhyHome, "it is the home folder or a folder above it, and trusting it trusts every folder below it"
		return verdict, true
	}
	above, aboveErr := folderFiles(folder, home)
	below := lookBelow(folder, lookBelowEntries, lookBelowFor)
	here := slices.Concat(named, above, below.in)
	for _, word := range protocol.FolderTrustDeclares {
		if slices.Contains(here, word) || slices.Contains(below.below, word) {
			verdict.words = append(verdict.words, word)
		}
	}
	switch {
	case aboveErr != nil:
		verdict.why, verdict.reason = protocol.FolderTrustWhyUnlooked, "the folder and the folders above it could not be looked in"
	case len(here) > 0:
		verdict.reason = "the folder declares " + declaresPhrase(verdict.words) + ", and a start answers it only for a folder that declares nothing"
	case len(verdict.words) > 0:
		verdict.why, verdict.reason = protocol.FolderTrustWhyBelow, "a folder below it holds "+declaresPhrase(verdict.words)+", which trusting the folder would load at a later start there"
	case below.shared != "":
		verdict.why, verdict.reason = protocol.FolderTrustWhyShared, below.shared+", and what another user puts there would load at a later start with no question"
	case below.unlooked != "":
		verdict.why, verdict.reason = protocol.FolderTrustWhyUnlooked, below.unlooked
	}
	return verdict, true
}

// resolvedHome is the home folder with every link resolved.
func resolvedHome() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(home)
}

// reportableFolder says whether folder can go in a result as the folder a start
// judged (dispatchResult.folderTrustFolder): absolute, at most
// folderTrustFolderBytes, and only characters that are drawn (no control or
// format character, no line separator). A folder that cannot is not answered
// for: the record would not say what was trusted.
func reportableFolder(folder string) bool {
	if !strings.HasPrefix(folder, "/") || len(folder) > folderTrustFolderBytes || !utf8.ValidString(folder) {
		return false
	}
	for _, r := range folder {
		if !unicode.IsGraphic(r) {
			return false
		}
	}
	return true
}

// folderTrustFolderBytes is the longest folder a result reports (the contract's
// FOLDER_TRUST_FOLDER_BYTES).
const folderTrustFolderBytes = 1024

// declaresPhrase names words of protocol.FolderTrustDeclares in English.
func declaresPhrase(words []string) string {
	said := map[string]string{"settings": "project settings", "hooks": "hooks that run commands", "mcp": "MCP servers"}
	var names []string
	for _, word := range words {
		names = append(names, said[word])
	}
	if len(names) < 2 {
		return strings.Join(names, "")
	}
	return strings.Join(names[:len(names)-1], ", ") + " and " + names[len(names)-1]
}

// projectFiles are the files a folder, or a folder above it, holds that the CLI
// loads once that folder is trusted, and the word each one declares. Claude
// Code 2.1.346 named each file in its question (testdata/screens/cl-folder-trust-*),
// the last one "here or above".
//
// ⚠ ANY OTHER .claude COUNTS TOO. 2.1.347 also named agents, skills, commands and
// workflows, those of a folder above included, and the hooks agents and skills
// declare; 2.1.353 asks the same question whatever the folder loads (both
// measured 2026-12-19), so nothing but this look finds them.
var projectFiles = []struct{ name, word string }{
	{filepath.Join(".claude", "settings.json"), "settings"},
	{filepath.Join(".claude", "settings.local.json"), "settings"},
	{".claude", "settings"},
	{".mcp.json", "mcp"},
}

// folderFiles names what folder, and each folder above it up to home or the
// file system root, declares by holding one of projectFiles, in
// protocol.FolderTrustDeclares order. It errs when it cannot tell.
//
// ⚠ LSTAT ONLY. Nothing is opened or read: what a file says is the CLI's to
// read once a person trusts the folder, and opening a FIFO there would hang the
// start. Anything at the name counts, a directory or a broken link too. The
// file system compares the name as it does for the CLI's own open: one that
// ignores case finds .Claude/settings.json here as the CLI would.
//
// The home folder's own .claude is the account's settings, not a project's, so
// at the home folder only .mcp.json is looked for.
func folderFiles(folder, home string) ([]string, error) {
	found := map[string]bool{}
	for dir := folder; ; dir = filepath.Dir(dir) {
		for _, file := range projectFiles {
			if dir == home && file.word == "settings" {
				continue
			}
			_, err := os.Lstat(filepath.Join(dir, file.name))
			switch {
			case err == nil:
				found[file.word] = true
			case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
			default:
				return nil, err
			}
		}
		if dir == home || dir == filepath.Dir(dir) {
			break
		}
	}
	var words []string
	for _, word := range protocol.FolderTrustDeclares {
		if found[word] {
			words = append(words, word)
		}
	}
	return words, nil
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
// names any other folder: compared whole, as the matcher read it. A path drawn over
// several rows is the folder only when the rows are exactly how the CLI draws it.
// However it is drawn, no other folder on this host may be drawn the same
// (drawnAlike).
func folderNamed(cwd string) func(activity.DialogMatch) string {
	return func(match activity.DialogMatch) string {
		folder, err := namedFolder(cwd)
		if err != nil {
			return "the folder this start named could not be resolved"
		}
		var breaks []activity.Break
		same := match.Path == folder
		if match.Wrapped != nil {
			breaks, same = match.Wrapped.Is(folder)
		}
		if !same {
			return "it names a folder this start did not name"
		}
		if drawnAlike(folder, breaks) {
			return "another folder could be drawn the same: one whose name differs only by a space that does not show, or the agent cannot list the folders to see"
		}
		return ""
	}
}

// drawnAlike says whether another folder may stand behind rows that show folder
// broken at breaks. The CLI drops the space it breaks a row at, so `issue 42` and
// `issue42` broken there are drawn the same, and the screen cannot tell them apart;
// what is on the disk can. The end of the path is a break too: a space after it
// looks like the rest of the row. A name on folder's way that differs from folder's
// only in the space at a break makes the answer yes, and so does a folder that
// cannot be listed.
func drawnAlike(folder string, breaks []activity.Break) bool {
	breaks = append(slices.Clone(breaks), activity.Break{Start: len(folder), End: len(folder)})
	for start := 1; start < len(folder); {
		end := len(folder)
		if next := strings.IndexByte(folder[start:], '/'); next >= 0 {
			end = start + next
		}
		name := folder[start:end]
		// What is drawn of the name, between its breaks.
		drawn, from := []string{}, 0
		for _, at := range breaks {
			if at.End < start || at.Start > end {
				continue
			}
			drawn = append(drawn, name[from:max(from, at.Start-start)])
			from = min(len(name), max(from, at.End-start))
		}
		if len(drawn) > 0 {
			drawn = append(drawn, name[from:])
			entries, err := os.ReadDir(folder[:start])
			if err != nil || slices.ContainsFunc(entries, func(entry os.DirEntry) bool { return entry.Name() != name && drawnAs(entry.Name(), drawn) }) {
				return true
			}
		}
		start = end + 1
	}
	return false
}

// drawnAs is whether a name is these parts with nothing but spaces between them, of
// any kind: a row is read without the ones at its ends.
func drawnAs(name string, parts []string) bool {
	for i, part := range parts {
		rest, found := strings.CutPrefix(name, part)
		if !found {
			return false
		}
		if name = rest; i < len(parts)-1 {
			name = strings.TrimLeftFunc(rest, unicode.IsSpace)
		}
	}
	return name == ""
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
// selected, and passes the step's check (the folder) every time and its last look
// (what the folder declares) once more. A move the CLI did not take is pressed
// again, at most three times. Anything else answers START_WAITING and sends
// nothing more.
//
// ⚠ THE ROW IS FOUND BY WHAT IT SAYS, AND CHECKED AGAIN BEFORE ENTER. The keys
// move a cursor; what Enter then chooses is whatever is selected by then. Claude
// Code 2.1.346 redraws a moved cursor in under 20 ms (measured in tmux on the plan
// dialog), so the second read waits a key gap and gives the redraw up to
// keysSettle; a read where the dialog is not the one matched ends it at once.
func (d dispatcher) acceptDialog(ctx context.Context, target dispatchTarget, seen dispatchLook, lines []string, cli *cliSight, step *startDialog, program string) (dispatchLook, error) {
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
	match, ok := dialog.Match(lines)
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
	prior := seen.aiPID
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
			now.aiBefore, prior = prior, now.aiPID
			own, why := cli.own(now)
			if why != "" {
				return stop(now, why)
			}
			again, ok := dialog.Match(own)
			if !ok || now.profile() != program || now.state() != activity.StateWaiting {
				return stop(now, "the "+step.what+" changed before it was accepted")
			}
			// ⚠ LOOKED AT AGAIN WHILE THE ANSWER IS ONE KEY AWAY. The first look was
			// before the keys that moved the cursor, which a slow CLI can make a matter
			// of seconds, and Enter trusts whatever is there by then.
			if step.last != nil && again.Selected == again.Accept {
				if why := step.last(own); why != "" {
					return stop(now, "a "+step.what+": "+why)
				}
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
	// made is the session the server meant, by when the engine started it; nil when the
	// server did not say. Every look compares it, and nothing is written without a look:
	// the id gets another shell only once the machine restarted, and with it this agent.
	made *sessionMade
	// typing hears of every key and text; nil for nobody.
	typing Typing
}

func (n nativeDispatch) look(ctx context.Context) (dispatchLook, error) {
	return n.read(ctx, false)
}

// lookOrdered is look that also checks the processes before it reads the screen
// (orderedTarget).
func (n nativeDispatch) lookOrdered(ctx context.Context) (dispatchLook, error) {
	return n.read(ctx, true)
}

func (n nativeDispatch) read(ctx context.Context, ordered bool) (dispatchLook, error) {
	var early *activity.Pass
	if ordered {
		early = n.observer.Begin()
	}
	reply, err := n.request(ctx, nativeSession.Request{Action: "tail", ID: n.id})
	if err != nil {
		return dispatchLook{}, err
	}
	info := reply.Info
	if info == nil || info.Activity == nil || info.PID == nil {
		return dispatchLook{}, refuse("SESSION_ENGINE_UPDATE_REQUIRED", "The session engine did not report the facts a dispatch needs")
	}
	if err := n.made.check("The session engine", n.id, info.CreatedAt); err != nil {
		return dispatchLook{}, err
	}
	facts := info.Activity
	screen := activity.Screen{Lines: reply.Lines, CursorX: facts.CursorX, CursorY: facts.CursorY}
	pass := n.observer.Begin()
	target := activity.Target{
		Key:            activity.NativeKey(n.id),
		ShellPID:       *info.PID,
		ForegroundPgid: facts.ForegroundPgid,
		LastOutputAt:   facts.LastOutputAt,
		HumanInputAt:   facts.LastInputAt,
		InputSeq:       facts.InputSeq,
		Screen:         func() (activity.Screen, bool) { return screen, true },
	}
	judged := pass.Observe(target)
	aiBefore := 0
	if early != nil {
		aiBefore = early.FrontAI(activity.Target{Key: target.Key, ShellPID: *info.PID})
	}
	return dispatchLook{activity: judged, screen: screen, drawn: drawnBy(reply), pgid: facts.ForegroundPgid, inputSeq: facts.InputSeq, outputSeq: facts.OutputSeq, scrolled: int(facts.Scrolled), paste: facts.BracketedPaste, shellPID: *info.PID, key: activity.NativeKey(n.id), aiPID: pass.FrontAI(target), ownAI: pass.OwnAI(target), front: pass.FrontGroup(target), aiBefore: aiBefore}, nil
}

func (n nativeDispatch) clear(ctx context.Context) (dispatchLook, error) {
	return clearLine(ctx, n, n.observer, lineWaits)
}

// drawnBy is dispatchLook.drawn of a helper's answer, read with the screen itself;
// nil when the helper is older than those rows.
func drawnBy(reply nativeSession.Reply) func(context.Context) ([]string, error) {
	if len(reply.Drawn) == 0 {
		return nil
	}
	return func(context.Context) ([]string, error) { return reply.Drawn, nil }
}

// press writes the key's bytes through the helper's guarded send. A helper
// that predates keys other than Enter refuses them as an unknown key.
func (n nativeDispatch) press(ctx context.Context, seen dispatchLook, key string) error {
	bytes, ok := nativeSession.KeyBytes[key]
	if !ok {
		return refuse("KEY_UNKNOWN", "This agent does not know the key %q", key)
	}
	guard := &nativeSession.SendGuard{Pgid: seen.pgid, InputSeq: seen.inputSeq}
	if seen.guardOutput {
		output := seen.outputSeq
		guard.OutputSeq = &output
	}
	if err := n.typing.now(0); err != nil {
		return err
	}
	n.made.wrote()
	_, err := n.request(ctx, nativeSession.Request{Action: "send", ID: n.id, Data: bytes, Send: guard})
	if err != nil && err.Error() == "SEND_INVALID_KEY" && bytes != "\r" {
		return refuse("SESSION_ENGINE_UPDATE_REQUIRED", "The session runs in an older session engine, which presses no key but Enter. A session opened now runs in the new one")
	}
	return err
}

func (n nativeDispatch) write(ctx context.Context, seen dispatchLook, text string, paste, guardOutput bool) error {
	guard := &nativeSession.SendGuard{Paste: paste, Pgid: seen.pgid, InputSeq: seen.inputSeq}
	if guardOutput {
		output := seen.outputSeq
		guard.OutputSeq = &output
	}
	if err := n.typing.now(0); err != nil {
		return err
	}
	n.made.wrote()
	_, err := n.request(ctx, nativeSession.Request{Action: "send", ID: n.id, Data: text, Send: guard})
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
	result.FolderTrustDeclares = append([]string{}, seen.folderTrustDeclares...)
	if seen.folderTrustWhy != "" {
		result.FolderTrustWhy = ptr(seen.folderTrustWhy)
	}
	if seen.folderTrustFolder != "" {
		result.FolderTrustFolder = ptr(seen.folderTrustFolder)
	}
	if seen.bypassWarningWouldAccept {
		result.BypassWarningWouldAccept = ptr(true)
	}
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
	seen, err := dispatchWith(ctx, a.activity, a.nativeClient, a.notes, a.PinnedCLI, command, &a.localWaits, a.giveInlet, a.inlets.typing(key))
	a.markInlet(ctx, key, seen.activity, a.tmuxOnce(ctx))
	return seen, err
}

// Dispatch runs one dispatch for a caller on this host itself (`pdmux-agent
// session send`), through the same judging and guards as one from the server. typing
// hears of the keys before they are pressed.
func Dispatch(ctx context.Context, observer *activity.Observer, native *nativeSession.Client, command protocol.AgentDispatch, typing Typing) protocol.DispatchResult {
	seen, err := dispatchWith(ctx, observer, native, check.NoteStore{}, nil, command, nil, nil, typing)
	return dispatchResult(command, seen, err)
}

// runNoter is the dispatcher's note for a start or a prompt that asked for one
// (noteFolder): it notes the folder (cwd, else the session's own, which folder
// answers) and keeps the note under the dispatch's commandId. nil when the
// dispatch did not ask, or there is nowhere to keep it. A folder nobody can name
// leaves no note, and the check says that it cannot tell; a host that gave no
// answer is an error (PathResolver.base).
//
// ⚠ NOTHING OF THE NOTE IS LOGGED: it holds the folder, and file names stay
// hashes (internal/check/note.go).
func runNoter(notes check.NoteStore, command protocol.AgentDispatch, folder func(ctx context.Context, session string) (string, error)) func(ctx context.Context, cwd string) error {
	if !command.NoteFolder || notes.Dir == "" || command.Action != "start" && command.Action != "send" {
		return nil
	}
	session := deref(command.TmuxID)
	if command.Backend == "native" {
		session = strings.ToLower(deref(command.SessionID))
	}
	return func(ctx context.Context, cwd string) error {
		dir, err := "", errNoSession
		if cwd != "" {
			dir, err = namedFolder(cwd)
		} else if folder != nil {
			if dir, err = folder(ctx, session); err != nil && err != errNoSession {
				return err
			}
		}
		if err != nil || dir == "" {
			// No note: the check says it cannot tell.
			return nil
		}
		note, keep := check.TakeNote(ctx, dir, check.DefaultNoteLimits, time.Now())
		if !keep {
			return nil
		}
		note.Backend, note.Session = command.Backend, session
		_ = notes.Write(command.CommandID, note, time.Now())
		return nil
	}
}

func dispatchWith(ctx context.Context, observer *activity.Observer, native *nativeSession.Client, notes check.NoteStore, pinned func(string) string, command protocol.AgentDispatch, reminders *localWaits, inlet inletGiver, typing Typing) (dispatchLook, error) {
	if observer == nil {
		return dispatchLook{}, refuse("DISPATCH_UNSUPPORTED", "This agent does not judge sessions")
	}
	var made *sessionMade
	if command.SessionCreatedAt != nil {
		made = &sessionMade{at: *command.SessionCreatedAt}
	}
	var target dispatchTarget
	switch {
	case command.Backend == "native" && command.SessionID != nil:
		if native == nil {
			return dispatchLook{}, refuse("SESSION_NOT_FOUND", "This agent runs no native sessions")
		}
		target = nativeDispatch{client: native, observer: observer, id: *command.SessionID, made: made, typing: typing}
	case command.Backend == "tmux" && command.TmuxID != nil:
		target = tmuxDispatch{
			made:     made,
			typing:   typing,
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
	d.observer, d.pinned, d.reminders, d.inlet = observer, pinned, reminders, inlet
	d.codexChat = codexChatProgram()
	d.reminderTarget = dispatchKey(command)
	if command.SessionCreatedAt != nil {
		d.reminderBirth = *command.SessionCreatedAt
	}
	if dir := observer.HookDir(); dir != "" {
		records := activity.ToolRecord{Dir: dir}
		d.mark = func(key, profile string) { _ = records.Mark(key, command.CommandID, profile, time.Now()) }
	}
	d.note = runNoter(notes, command, PathResolver{Home: term.HomeDir(), Native: native, Tmux: HostTmux}.base)
	return d.run(ctx, target, command)
}

// codexChatProgram is this agent's file where it can start a chat's Codex, "" elsewhere. A test
// replaces it.
var codexChatProgram = func() string {
	if runtime.GOOS == "windows" {
		return ""
	}
	program, err := os.Executable()
	if err != nil || !sys.IsProgram(program) {
		return ""
	}
	return program
}

// run carries out one dispatch frame against a target.
func (d dispatcher) run(ctx context.Context, target dispatchTarget, command protocol.AgentDispatch) (dispatchLook, error) {
	if command.Action == "start" && command.ExpectedProfile != nil {
		if *command.ExpectedProfile != deref(command.Program) || command.ExpectedCliID != nil {
			return dispatchLook{}, refuse("CONVERSATION_CHANGED", "The launch target changed")
		}
		d.chatLaunch = true
	} else if command.ExpectedProfile != nil || command.ExpectedCliID != nil {
		target = conversationTarget{target, command.ExpectedProfile, command.ExpectedCliID}
	}
	if command.Inlet != nil && *command.Inlet {
		// ⚠ NEVER TYPED INSTEAD: what cannot be handed over goes back to the server.
		if d.inlet == nil {
			return dispatchLook{}, refuse("INLET_GONE", "Nothing here can hand a text to an AI CLI; nothing was handed over")
		}
		return d.inlet(ctx, d, target, command)
	}
	switch command.Action {
	case "screen":
		return target.look(ctx)
	case "send":
		return d.send(ctx, target, command.Text, command.Submit)
	case "keys":
		if command.Answer != nil {
			return d.answer(ctx, target, command)
		}
		return d.keysAsked(ctx, target, command.Keys, command.Text, command.Submit, deref(command.Program), deref(command.AskID))
	case "interrupt":
		return d.interrupt(ctx, target, deref(command.Program), command.BusyOnly)
	case "start":
		return d.start(ctx, target, deref(command.Program), deref(command.Model), deref(command.Effort), command.PermissionMode, deref(command.Cwd), startConsentOf(command))
	}
	return dispatchLook{}, refuse("DISPATCH_UNSUPPORTED", "This agent does not know the action %q", command.Action)
}

func deref(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}
