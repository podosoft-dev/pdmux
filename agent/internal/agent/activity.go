package agent

import (
	"context"
	"fmt"
	"strconv"
	"strings"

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
func annotateActivity(ctx context.Context, observer *activity.Observer, client *nativeSession.Client, sessions []protocol.MuxSession, natives map[string]nativeSession.Info) {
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
				session.Activity = pass.Observe(nativeTarget(ctx, client, info))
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
				for _, pane := range list {
					panes[pane.Session] = append(panes[pane.Session], pane)
					observer.TmuxServer(pane.Socket, pane.ServerID)
				}
			}
		}
		var judged []*protocol.MuxActivity
		for _, pane := range panes[*session.TmuxID] {
			if pane.Dead {
				continue
			}
			judged = append(judged, pass.Observe(activity.Target{
				Key:      pane.Key(),
				ShellPID: pane.PID,
				// tmux keeps the last output time per window, in seconds.
				Revision:       fmt.Sprintf("%s:%d:%d:%t", pane.Activity, pane.CursorX, pane.CursorY, pane.InMode),
				RevisionSecond: activitySecond(pane.Activity),
				Screen:         func() (activity.Screen, bool) { return activity.CapturePane(ctx, tmux, pane) },
			}))
		}
		session.Activity = activity.Strongest(judged)
	}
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
		target.LastOutputAt, target.HumanInputAt = facts.LastOutputAt, facts.LastInputAt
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
