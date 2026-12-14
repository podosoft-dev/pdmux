package activity

import (
	"context"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// PaneFormat is the tmux format ListPanes parses: one pane per line.
const PaneFormat = "#{session_id}\t#{pane_id}\t#{pane_pid}\t#{cursor_x}\t#{cursor_y}\t#{pane_dead}\t#{pane_in_mode}\t#{window_activity}\t#{socket_path}"

// tmuxTimeoutMs bounds each tmux call: a wedged server costs this pass its
// activity, never the heartbeat.
const tmuxTimeoutMs = 3_000

// Pane is one tmux pane.
type Pane struct {
	Session, ID      string
	PID              int
	CursorX, CursorY int
	Dead, InMode     bool
	// Activity is the window's last-output time, which tmux keeps per window.
	Activity string
	Socket   string
}

// ListPanes lists every pane of the tmux server the agent talks to.
func ListPanes(ctx context.Context, tmux string) ([]Pane, bool) {
	result := sys.Run(ctx, tmux, sys.TmuxUTF8("list-panes", "-a", "-F", PaneFormat), sys.Options{TimeoutMs: tmuxTimeoutMs})
	if result.Code != 0 {
		return nil, false
	}
	return ParsePanes(result.Stdout), true
}

// ParsePanes reads ListPanes output, skipping lines it cannot read.
func ParsePanes(text string) []Pane {
	var panes []Pane
	for _, line := range strings.Split(text, "\n") {
		parts := strings.Split(line, "\t")
		if len(parts) < 9 {
			continue
		}
		pid, err := strconv.Atoi(parts[2])
		if err != nil || pid <= 0 {
			continue
		}
		x, _ := strconv.Atoi(parts[3])
		y, _ := strconv.Atoi(parts[4])
		panes = append(panes, Pane{
			Session: parts[0], ID: parts[1], PID: pid, CursorX: x, CursorY: y,
			Dead: parts[5] == "1", InMode: parts[6] == "1", Activity: parts[7], Socket: parts[8],
		})
	}
	return panes
}

// CapturePane is a pane's visible screen as plain text.
func CapturePane(ctx context.Context, tmux string, pane Pane) (Screen, bool) {
	result := sys.Run(ctx, tmux, []string{"capture-pane", "-p", "-t", pane.ID}, sys.Options{TimeoutMs: tmuxTimeoutMs})
	if result.Code != 0 {
		return Screen{}, false
	}
	lines := strings.Split(strings.TrimRight(result.Stdout, "\n"), "\n")
	for i, line := range lines {
		lines[i] = strings.TrimRight(line, " ")
	}
	return Screen{Lines: lines, CursorX: pane.CursorX, CursorY: pane.CursorY}, true
}

// rank orders states by how much a person needs to know: a session with one
// pane waiting is a session waiting, and only a session whose every pane is a
// prompt with nothing running is free.
var rank = map[string]int{
	StateWaiting: 6, StateBusy: 5, StateDraft: 4, StateIdle: 3, StateUnknown: 2, StateProgram: 1, StateShell: 0,
}

// Strongest picks the pane a session's activity reports.
func Strongest(activities []*protocol.MuxActivity) *protocol.MuxActivity {
	var best *protocol.MuxActivity
	for _, activity := range activities {
		if activity == nil {
			continue
		}
		if best == nil || rank[activity.State] > rank[best.State] {
			best = activity
		}
	}
	return best
}
