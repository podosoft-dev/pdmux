package agent

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/charmbracelet/x/ansi"
	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// historyTailRows is how much of an older engine's history stands in for its
// screen: that engine has no `tail`, and its history of a normal screen is the
// whole scrollback.
const historyTailRows = 60

// annotateActivity sets what each session is doing, over one process snapshot.
// A tmux session reports its most pressing pane.
func annotateActivity(ctx context.Context, observer *activity.Observer, client *nativeSession.Client, sessions []protocol.MuxSession, natives map[string]nativeSession.Info, began time.Time) {
	if observer == nil {
		return
	}
	if len(sessions) == 0 {
		observer.Forget()
		return
	}
	pass := observer.Begin()
	defer pass.End()
	var panes map[string][]activity.Pane
	tmux := ""
	for i := range sessions {
		session := &sessions[i]
		if session.Backend != nil && *session.Backend == "native" {
			if session.SessionID == nil || client == nil {
				continue
			}
			if info, ok := natives[*session.SessionID]; ok && info.PID != nil {
				target := nativeTarget(ctx, client, info)
				session.Activity = pass.Observe(target)
				session.Shell, session.ForegroundProgram = pass.DisplayNames(target, session.Activity, info.CreatedAt)
			}
			continue
		}
		if session.TmuxID == nil {
			continue
		}
		if panes == nil {
			panes = map[string][]activity.Pane{}
			tmux = sys.ResolveBinary("tmux", "")
			if list, ok := activity.ListPanes(ctx, tmux); ok {
				live := map[string]bool{}
				for _, pane := range list {
					panes[pane.Session] = append(panes[pane.Session], pane)
					observer.TmuxServer(pane.Socket, pane.ServerID)
					live[pane.Session] = true
				}
				observer.KeepTmuxTyped(live)
				observer.KeepTmuxAnswers(live)
			}
		}
		var boxText, field bool
		var pid int
		session.Activity, boxText, field, pid = judgeTmuxSession(ctx, observer, pass, tmux, *session.TmuxID, panes[*session.TmuxID])
		session.Shell, session.ForegroundProgram = pass.DisplayNames(activity.Target{ShellPID: pid}, session.Activity, 0)
		noteAnswers(observer, *session.TmuxID, session.Activity, boxText, field, began)
	}
}

// judgeTmuxSession judges the panes of tmux session id; the session reports its
// most pressing one. boxText says a pane showed text typed in the CLI's input
// box, or no screen was read there, which may hide text. field says the pane
// reported has the cursor in its dialog's own text field (dialogField).
func judgeTmuxSession(ctx context.Context, observer *activity.Observer, pass *activity.Pass, tmux, id string, panes []activity.Pane) (*protocol.MuxActivity, bool, bool, int) {
	var judged []*protocol.MuxActivity
	boxText := false
	fields := map[*protocol.MuxActivity]bool{}
	shellPIDs := map[*protocol.MuxActivity]int{}
	for _, pane := range panes {
		if pane.Dead {
			continue
		}
		var shown *activity.Screen
		judged = append(judged, pass.Observe(activity.Target{
			Key:      pane.Key(),
			ShellPID: pane.PID,
			// Typing reaches the session's active pane; every pane of it says so.
			HumanInputAt: observer.TmuxTypedAt(id),
			// tmux keeps the last output time per window, in seconds.
			Revision:       fmt.Sprintf("%s:%d:%d:%t", pane.Activity, pane.CursorX, pane.CursorY, pane.InMode),
			RevisionSecond: activitySecond(pane.Activity),
			Screen: func() (activity.Screen, bool) {
				screen, ok := activity.CapturePane(ctx, tmux, pane)
				if ok {
					shown = &screen
				}
				return screen, ok
			},
		}))
		last := judged[len(judged)-1]
		if last == nil {
			continue
		}
		shellPIDs[last] = pane.PID
		if last.Profile != nil {
			// An unread screen may hide text in the box: in doubt, typing.
			boxText = boxText || boxShows(observer, pane.Key())
			if answers := profileAnswers(observer, last); answers != nil && last.State == activity.StateWaiting {
				// A verdict kept from an earlier look read no screen now.
				if shown == nil {
					if screen, ok := activity.CapturePane(ctx, tmux, pane); ok {
						shown = &screen
					}
				}
				fields[last] = shown != nil && dialogField(last, answers, shown.Lines)
			}
		}
	}
	strongest := activity.Strongest(judged)
	return strongest, boxText, fields[strongest], shellPIDs[strongest]
}

// activitySecond reads tmux's window activity, a Unix time in seconds; 0 when it
// is not one, which reuses nothing.
func activitySecond(value string) int64 {
	second, err := strconv.ParseInt(value, 10, 64)
	if err != nil || second <= 0 {
		return 0
	}
	return second
}

// nativeTarget describes a native session to the observer.
func nativeTarget(ctx context.Context, client *nativeSession.Client, info nativeSession.Info) activity.Target {
	target := activity.Target{Key: activity.NativeKey(info.ID), ShellPID: *info.PID}
	if facts := info.Activity; facts != nil {
		target.ForegroundPgid = facts.ForegroundPgid
		target.LastOutputAt, target.HumanInputAt, target.InputSeq = facts.LastOutputAt, facts.LastInputAt, facts.InputSeq
		target.Revision = fmt.Sprintf("%d:%d:%d:%d", facts.OutputSeq, facts.InputSeq, facts.CursorX, facts.CursorY)
	}
	target.Screen = func() (activity.Screen, bool) {
		reply, err := client.Request(ctx, nativeSession.Request{Action: "tail", ID: info.ID})
		if err == nil && reply.Info != nil && reply.Info.Activity != nil {
			return activity.Screen{Lines: reply.Lines, CursorX: reply.Info.Activity.CursorX, CursorY: reply.Info.Activity.CursorY}, true
		}
		if err == nil || err.Error() != "INVALID_SESSION_ACTION" {
			return activity.Screen{}, false
		}
		// An engine older than `tail`: its history, without the cursor, so no
		// draft can be read from it.
		reply, err = client.Request(ctx, nativeSession.Request{Action: "history", ID: info.ID})
		if err != nil {
			return activity.Screen{}, false
		}
		lines := reply.Lines
		if !reply.ScreenOnly && len(lines) > historyTailRows {
			lines = lines[len(lines)-historyTailRows:]
		}
		plain := make([]string, len(lines))
		for i, line := range lines {
			plain[i] = strings.TrimRight(ansi.Strip(line), " ")
		}
		return activity.Screen{Lines: plain, CursorX: -1, CursorY: -1}, true
	}
	return target
}

// typedKey hears a person's key through a viewer, in a session of backend: it
// tells the observer (tell, for a tmux session) and, in a session a dispatch
// named lately, asks for an early heartbeat, as a hook's prompt does, so a
// run's hold stops within the early beat's minimum gap and not up to a whole
// interval later.
//
// ⚠ ONLY THERE. A typed key comes with every keystroke, and the early beat is
// one heartbeat per minEarlyGap while anyone types: 30 a minute against the
// default 12, about 1.8 KB and 0.3 KB per session each (measured 2026-12-14).
// The agent is not told which sessions a run holds; a session a dispatch named
// in the last dispatchedFor is the nearest it knows. Elsewhere the key reaches
// the server with the next regular heartbeat.
func (a *Agent) typedKey(backend string, tell func(string, time.Time)) func(string, time.Time) {
	return func(id string, at time.Time) {
		if tell != nil {
			tell(id, at)
		}
		if a.dispatched.named(backend+":"+id, at) {
			a.requestHeartbeat()
		}
	}
}

// dispatchedFor is how long a session a dispatch named keeps the early beat on
// a typed key: a run that holds a session dispatches to it at least when it
// starts and prompts the CLI, and may then wait for hours. As long as the tool
// record keeps a dispatch's mark.
const dispatchedFor = activity.ToolRecordMaxAge

// dispatchedSessions are the sessions dispatches named, by dispatchKey, with
// when the last one did. In memory: after a restart a session has the early
// beat again from its next dispatch.
type dispatchedSessions struct {
	mu sync.Mutex
	at map[string]time.Time
}

func (d *dispatchedSessions) note(key string, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.at == nil {
		d.at = map[string]time.Time{}
	}
	for old, at := range d.at {
		if now.Sub(at) >= dispatchedFor {
			delete(d.at, old)
		}
	}
	d.at[key] = now
}

// any is whether a dispatch named some session within dispatchedFor.
func (d *dispatchedSessions) any(now time.Time) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, at := range d.at {
		if now.Sub(at) < dispatchedFor {
			return true
		}
	}
	return false
}

func (d *dispatchedSessions) named(key string, now time.Time) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	at, ok := d.at[key]
	return ok && now.Sub(at) < dispatchedFor
}

// tmuxTyped tells the observer of a person typing into a tmux session through a
// viewer; nil without an observer.
func tmuxTyped(observer *activity.Observer) func(string, time.Time) {
	if observer == nil {
		return nil
	}
	return func(id string, at time.Time) { observer.TmuxTyped(id, at.UnixMilli()) }
}

// boxShows: the last look at pane `key` found text in the CLI's input box, or
// read no screen there, which may hide text: in doubt, typing (answer.go).
func boxShows(observer *activity.Observer, key string) bool {
	text, read := observer.InputBox(key)
	return text || !read
}
