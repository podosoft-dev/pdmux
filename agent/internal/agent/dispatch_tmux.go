package agent

import (
	"context"
	"regexp"
	"slices"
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
}

func (t tmuxDispatch) activePane(ctx context.Context) (activity.Pane, error) {
	if !tmuxSessionID.MatchString(t.id) {
		return activity.Pane{}, refuse("SESSION_NOT_FOUND", "%q is not a tmux session id", t.id)
	}
	result := sys.Run(ctx, t.tmux, []string{"display-message", "-p", "-t", t.id, "#{pane_id}"}, sys.Options{TimeoutMs: 4000})
	id := strings.TrimSpace(result.Stdout)
	if result.Code != 0 || id == "" {
		return activity.Pane{}, refuse("SESSION_NOT_FOUND", "There is no tmux session %s", t.id)
	}
	panes, ok := activity.ListPanes(ctx, t.tmux)
	if !ok {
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
	pass := t.observer.Begin()
	target.Screen = func() (activity.Screen, bool) { return screen, read }
	judged := pass.Observe(target)
	seen := dispatchLook{activity: judged, screen: screen, pgid: t.foreground(pane.PID), pane: pane.ID, scrolled: pane.History, shellPID: pane.PID, key: pane.Key(), aiPID: pass.FrontAI(target), front: pass.FrontGroup(target), aiBefore: aiBefore}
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

// still reads the pane again right before a write: the same pane active, not in
// copy mode, the same foreground process group.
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
	argv := append([]string{"send-keys", "-t", pane.ID}, args...)
	if result := sys.Run(ctx, t.tmux, argv, sys.Options{TimeoutMs: 4000}); result.Code != 0 {
		return refuse("DISPATCH_FAILED", "tmux did not take the key")
	}
	return nil
}

func (t tmuxDispatch) write(ctx context.Context, seen dispatchLook, text string, paste, _ bool) error {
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
	// -p marks the paste when the program asked for that; -d drops the buffer.
	if result := sys.Run(ctx, t.tmux, []string{"paste-buffer", "-p", "-d", "-b", t.buffer, "-t", pane.ID}, options); result.Code != 0 {
		_ = sys.Run(ctx, t.tmux, []string{"delete-buffer", "-b", t.buffer}, sys.Options{TimeoutMs: 4000})
		return refuse("DISPATCH_FAILED", "tmux did not paste the text")
	}
	return nil
}
