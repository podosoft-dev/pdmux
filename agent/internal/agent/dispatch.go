package agent

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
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
}

func newDispatcher(profiles []activity.Profile) dispatcher {
	return dispatcher{profiles: profiles, verifyFor: 3 * time.Second, pollEvery: 250 * time.Millisecond, steadyFor: 2 * time.Second, settleFor: 5 * time.Second}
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

// start types a CLI's command line into an empty shell and waits until the CLI
// asks for a prompt.
func (d dispatcher) start(ctx context.Context, target dispatchTarget, program, model, effort, mode, cwd string) (dispatchLook, error) {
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
	if seen, err = d.paste(ctx, target, seen, line, emptyShell); err != nil {
		return seen, err
	}
	if err := target.write(ctx, seen, "\r", false, false); err != nil {
		return seen, err
	}
	began := time.Now()
	var idleSince time.Time
	for {
		if err := d.wait(ctx, d.pollEvery); err != nil {
			return seen, refuse("START_TIMEOUT", "%s did not become ready in time", program)
		}
		now, err := target.look(ctx)
		if err != nil {
			return now, err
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
					return now, nil
				}
			case activity.StateWaiting:
				// A folder-trust or sign-in question: the caller decides.
				return now, refuse("START_WAITING", "%s started and is asking something first", program)
			}
			continue
		}
		if now.state() == activity.StateShell && time.Since(began) > d.settleFor {
			return now, refuse("START_FAILED", "The shell is back at its prompt: %s did not start", program)
		}
	}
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
	return dispatchLook{activity: judged, screen: screen, pgid: facts.ForegroundPgid, inputSeq: facts.InputSeq, outputSeq: facts.OutputSeq, paste: facts.BracketedPaste}, nil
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
	seen, err := a.runDispatch(ctx, command)
	result := dispatchResult(command, seen, err)
	a.logger.Info("Ran dispatch",
		log.F("action", command.Action),
		log.F("backend", command.Backend),
		log.F("code", result.Code),
		log.F("textBytes", len(command.Text)))
	a.client.Send(&protocol.DispatchResultFrame{Result: result})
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
	key := command.Backend + ":" + deref(command.SessionID) + deref(command.TmuxID)
	if !a.dispatchLocks.claim(key) {
		return dispatchLook{}, refuse("SESSION_BUSY", "Another dispatch is working in this session")
	}
	defer a.dispatchLocks.release(key)
	return dispatchWith(ctx, a.activity, a.nativeClient, command)
}

// Dispatch runs one dispatch for a caller on this host itself (`pdmux-agent
// session send`), through the same judging and guards as one from the server.
func Dispatch(ctx context.Context, observer *activity.Observer, native *nativeSession.Client, command protocol.AgentDispatch) protocol.DispatchResult {
	seen, err := dispatchWith(ctx, observer, native, command)
	return dispatchResult(command, seen, err)
}

func dispatchWith(ctx context.Context, observer *activity.Observer, native *nativeSession.Client, command protocol.AgentDispatch) (dispatchLook, error) {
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
	switch command.Action {
	case "screen":
		return target.look(ctx)
	case "send":
		return d.send(ctx, target, command.Text, command.Submit)
	case "start":
		return d.start(ctx, target, deref(command.Program), deref(command.Model), deref(command.Effort), command.PermissionMode, deref(command.Cwd))
	}
	return dispatchLook{}, refuse("DISPATCH_UNSUPPORTED", "This agent does not know the action %q", command.Action)
}

func deref(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}
