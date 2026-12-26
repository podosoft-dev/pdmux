package agent

import (
	"context"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

var tmuxSessionID = regexp.MustCompile(`^\$[0-9]{1,16}$`)

// tmuxDispatch dispatches into the active pane of a tmux session.
//
// ⚠ BEST EFFORT, NOT A COMPARE-AND-SET. tmux takes text from any client with no
// condition attached, so the pane, its mode and its foreground process group are
// read again right before each write, and a person who types in between is not
// seen at all. A native session's helper checks at the writer itself; this one
// narrows the window and says so.
type tmuxDispatch struct {
	tmux     string
	observer *activity.Observer
	snapshot func() (activity.Table, bool)
	profiles []activity.Profile
	// id is the session's tmux id (`$3`).
	id string
	// buffer names the paste buffer, so a dispatch never reuses or clobbers one a
	// person or another dispatch left behind.
	buffer string
	// made is the session the server meant, by when tmux created it; nil when the
	// server did not say.
	made *sessionMade
	// typing hears of every key and text; nil for nobody.
	typing Typing
}

// sessionMade tells the session a dispatch was sent for from one that has the same id now:
// a restarted tmux server numbers from $0 again, and a native session a restarted machine
// ended comes back under its id with a new shell.
//
// ⚠ IN WHOLE SECONDS, AS TMUX SAYS IT. A session created in the same second as the one
// before it cannot be told from it.
type sessionMade struct {
	// at is when the server saw it created, in seconds.
	at int64
	// typed says this dispatch has written into it.
	typed bool
}

// check compares at with created, what says (tmux, or the session engine) tells of the
// session id now; 0 when it tells nothing.
//
// ⚠ SESSION_MAY_BE_ANOTHER SAYS THAT NOTHING WAS TYPED, and a caller may send the same
// again on it. Once this dispatch wrote something, the session that has it is gone.
func (m *sessionMade) check(says, id string, created int64) error {
	switch {
	case m == nil || created > 0 && created == m.at:
		return nil
	case m.typed:
		return refuse("SESSION_NOT_FOUND", "The session this was typed into has ended; another session has its id %s now", id)
	case created <= 0:
		return refuse("SESSION_MAY_BE_ANOTHER", "%s does not say when the session %s was created; nothing was typed", says, id)
	}
	return refuse("SESSION_MAY_BE_ANOTHER", "The session %s was created at another time than the one this was sent for; nothing was typed", id)
}

// wrote notes that something goes into the session now.
func (m *sessionMade) wrote() {
	if m != nil {
		m.typed = true
	}
}

// activePane is the pane a key or a text goes to: every look and every write reads it,
// and with it whether the session is still the one the dispatch was sent for.
func (t tmuxDispatch) activePane(ctx context.Context) (activity.Pane, error) {
	if !tmuxSessionID.MatchString(t.id) {
		return activity.Pane{}, refuse("SESSION_NOT_FOUND", "%q is not a tmux session id", t.id)
	}
	format := "#{pane_id}"
	if t.made != nil {
		format += " #{session_created}"
	}
	result := sys.Run(ctx, t.tmux, []string{"display-message", "-p", "-t", t.id, format}, sys.Options{TimeoutMs: 4000})
	if err := unanswered(ctx, result); err != nil {
		return activity.Pane{}, err
	}
	id, created, _ := strings.Cut(strings.TrimSpace(result.Stdout), " ")
	if result.Code != 0 || id == "" {
		return activity.Pane{}, refuse("SESSION_NOT_FOUND", "There is no tmux session %s", t.id)
	}
	at, _ := strconv.ParseInt(created, 10, 64)
	if err := t.made.check("tmux", t.id, at); err != nil {
		return activity.Pane{}, err
	}
	panes, result := activity.AskPanes(ctx, t.tmux)
	if err := unanswered(ctx, result); err != nil {
		return activity.Pane{}, err
	}
	if result.Code != 0 {
		return activity.Pane{}, refuse("SESSION_NOT_FOUND", "tmux did not list its panes")
	}
	for _, pane := range panes {
		if pane.ID == id {
			if pane.Dead {
				return pane, refuse("SESSION_NOT_FOUND", "The pane's program has exited")
			}
			return pane, nil
		}
	}
	return activity.Pane{}, refuse("SESSION_NOT_FOUND", "The session's active pane is gone")
}

func (t tmuxDispatch) foreground(pid int) int {
	table, ok := t.snapshot()
	if !ok {
		return 0
	}
	proc, ok := table.Proc(pid)
	if !ok {
		return 0
	}
	return proc.TPGID
}

func (t tmuxDispatch) look(ctx context.Context) (dispatchLook, error) {
	return t.read(ctx, false)
}

// lookOrdered is look that also checks the processes before it reads the screen
// (orderedTarget).
func (t tmuxDispatch) lookOrdered(ctx context.Context) (dispatchLook, error) {
	return t.read(ctx, true)
}

func (t tmuxDispatch) read(ctx context.Context, ordered bool) (dispatchLook, error) {
	pane, err := t.activePane(ctx)
	if err != nil {
		return dispatchLook{}, err
	}
	target := activity.Target{Key: pane.Key(), ShellPID: pane.PID}
	aiBefore := 0
	if ordered {
		aiBefore = t.observer.Begin().FrontAI(target)
	}
	screen, read := activity.CapturePane(ctx, t.tmux, pane)
	if !read && ctx.Err() != nil {
		// Not a look: without its screen a question that is still open may read as answered.
		return dispatchLook{}, timeout("tmux")
	}
	pass := t.observer.Begin()
	target.Screen = func() (activity.Screen, bool) { return screen, read }
	judged := pass.Observe(target)
	seen := dispatchLook{activity: judged, screen: screen, pgid: t.foreground(pane.PID), pane: pane.ID, scrolled: pane.History, shellPID: pane.PID, key: pane.Key(), aiPID: pass.FrontAI(target), ownAI: pass.OwnAI(target), front: pass.FrontGroup(target), aiBefore: aiBefore}
	seen.drawn = func(ctx context.Context) ([]string, error) {
		rows, ok := activity.CaptureDrawn(ctx, t.tmux, pane)
		if !ok {
			return nil, refuse("DISPATCH_FAILED", "tmux did not say how the screen is drawn")
		}
		return rows, nil
	}
	if judged != nil && judged.Profile != nil {
		for _, profile := range t.profiles {
			if profile.ID == *judged.Profile && profile.Launch != nil {
				seen.paste = profile.Launch.Paste
			}
		}
	}
	return seen, nil
}

// still reads the pane again right before a write: the same session, the same pane
// active, not in copy mode, the same foreground process group.
func (t tmuxDispatch) still(ctx context.Context, seen dispatchLook) (activity.Pane, error) {
	pane, err := t.activePane(ctx)
	if err != nil {
		return pane, err
	}
	if pane.ID != seen.pane {
		return pane, refuse("SEND_FOREGROUND_CHANGED", "Another pane became active")
	}
	if pane.InMode {
		return pane, refuse("TMUX_PANE_IN_MODE", "The pane is in copy mode")
	}
	if seen.pgid <= 0 {
		return pane, refuse("SEND_FOREGROUND_UNKNOWN", "This agent cannot tell who reads the pane's input")
	}
	if t.foreground(pane.PID) != seen.pgid {
		return pane, refuse("SEND_FOREGROUND_CHANGED", "Another program took the pane's input")
	}
	return pane, nil
}

// tmuxKeyNames are tmux's names for the keys that are not one plain
// character; the others go in literally (-l), so tmux reads none of them as a
// key name of its own.
var tmuxKeyNames = map[string]string{
	"enter": "Enter", "escape": "Escape", "tab": "Tab", "backtab": "BTab",
	"up": "Up", "down": "Down", "left": "Left", "right": "Right",
	"space": "Space", "backspace": "BSpace", "ctrl-c": "C-c",
}

// tmuxKeyArgs are the send-keys arguments after the target for one key.
func tmuxKeyArgs(key string) ([]string, bool) {
	if name, ok := tmuxKeyNames[key]; ok {
		return []string{name}, true
	}
	if bytes, ok := nativeSession.KeyBytes[key]; ok {
		return []string{"-l", bytes}, true
	}
	return nil, false
}

// moved says whether the screen changed since a look that guards the output. tmux
// keeps no count of the program's output: the screen itself is read again, and at a
// shell's prompt the cursor with it, which alone shows a space typed there.
func (t tmuxDispatch) moved(ctx context.Context, seen dispatchLook, pane activity.Pane) bool {
	if !seen.guardOutput {
		return false
	}
	screen, read := activity.CapturePane(ctx, t.tmux, pane)
	if !read || !slices.Equal(screen.Lines, seen.screen.Lines) {
		return true
	}
	return seen.state() == activity.StateShell && (screen.CursorX != seen.screen.CursorX || screen.CursorY != seen.screen.CursorY)
}

// started tells typing of the tmux command that types.
func (t tmuxDispatch) started(pid int) { _ = t.typing.now(pid) }

func (t tmuxDispatch) clear(ctx context.Context) (dispatchLook, error) {
	return clearLine(ctx, t, t.observer, lineWaits)
}

func (t tmuxDispatch) press(ctx context.Context, seen dispatchLook, key string) error {
	args, ok := tmuxKeyArgs(key)
	if !ok {
		return refuse("KEY_UNKNOWN", "This agent does not know the key %q", key)
	}
	pane, err := t.still(ctx, seen)
	if err != nil {
		return err
	}
	if t.moved(ctx, seen, pane) {
		return refuse("SEND_OUTPUT_CHANGED", "The screen changed since it was read; the key was not pressed")
	}
	if err := t.typing.now(0); err != nil {
		return err
	}
	t.made.wrote()
	argv := append([]string{"send-keys", "-t", pane.ID}, args...)
	if result := sys.Run(ctx, t.tmux, argv, sys.Options{TimeoutMs: 4000, Started: t.started}); result.Code != 0 {
		return refuse("DISPATCH_FAILED", "tmux did not take the key")
	}
	return nil
}

func (t tmuxDispatch) write(ctx context.Context, seen dispatchLook, text string, paste, guardOutput bool) error {
	if _, err := nativeSession.CheckSendText(text, paste); err != nil {
		return err
	}
	if !paste && text != "\r" {
		// Without paste this writes Enter; other keys go through press.
		return refuse("SEND_INVALID_KEY", "write presses no key but Enter")
	}
	pane, err := t.still(ctx, seen)
	if err != nil {
		return err
	}
	options := sys.Options{TimeoutMs: 4000}
	if !paste {
		if seen.guardOutput = guardOutput; t.moved(ctx, seen, pane) {
			return refuse("SEND_OUTPUT_CHANGED", "The screen changed since it was read; Enter was not pressed")
		}
		if err := t.typing.now(0); err != nil {
			return err
		}
		t.made.wrote()
		options.Started = t.started
		if result := sys.Run(ctx, t.tmux, []string{"send-keys", "-t", pane.ID, "Enter"}, options); result.Code != 0 {
			return refuse("DISPATCH_FAILED", "tmux did not take the key")
		}
		return nil
	}
	// Through stdin: text on the command line is readable by every local user.
	options.Stdin = strings.NewReader(text)
	if result := sys.Run(ctx, t.tmux, []string{"load-buffer", "-b", t.buffer, "-"}, options); result.Code != 0 {
		return refuse("DISPATCH_FAILED", "tmux did not take the text")
	}
	options.Stdin = nil
	if t.moved(ctx, seen, pane) {
		_ = sys.Run(ctx, t.tmux, []string{"delete-buffer", "-b", t.buffer}, sys.Options{TimeoutMs: 4000})
		return refuse("SEND_OUTPUT_CHANGED", "The screen changed since it was read; nothing was typed")
	}
	if err := t.typing.now(0); err != nil {
		_ = sys.Run(ctx, t.tmux, []string{"delete-buffer", "-b", t.buffer}, sys.Options{TimeoutMs: 4000})
		return err
	}
	t.made.wrote()
	options.Started = t.started
	// -p marks the paste when the program asked for that; -d drops the buffer.
	if result := sys.Run(ctx, t.tmux, []string{"paste-buffer", "-p", "-d", "-b", t.buffer, "-t", pane.ID}, options); result.Code != 0 {
		_ = sys.Run(ctx, t.tmux, []string{"delete-buffer", "-b", t.buffer}, sys.Options{TimeoutMs: 4000})
		return refuse("DISPATCH_FAILED", "tmux did not paste the text")
	}
	return nil
}
