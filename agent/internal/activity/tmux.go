package activity

import (
	"context"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// PaneFormat is the tmux format ListPanes parses: one pane per line.
const PaneFormat = "#{session_id}\t#{pane_id}\t#{pane_pid}\t#{cursor_x}\t#{cursor_y}\t#{pane_dead}\t#{pane_in_mode}\t#{window_activity}\t#{socket_path}\t#{pid}\t#{history_size}\t#{session_created}"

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
	// Server is the tmux server's pid (`#{pid}`), 0 when tmux did not say.
	Server int
	// ServerID names the server's run (ServerIdentity); ListPanes fills it.
	ServerID string
	// History is how many rows have scrolled off the pane's top.
	History   int
	CreatedAt int64
}

// Key names the pane's terminal as its hooks name it (KeyFromEnv).
func (p Pane) Key() string {
	return TmuxKey(p.Socket, p.ServerID, p.ID)
}

// ListPanes lists every pane of the tmux server the agent talks to.
func ListPanes(ctx context.Context, tmux string) ([]Pane, bool) {
	panes, result := AskPanes(ctx, tmux)
	return panes, result.Code == 0
}

// AskPanes is ListPanes with how tmux ended, for a caller that has to tell a tmux that says
// there is no server from one that gave no answer.
func AskPanes(ctx context.Context, tmux string) ([]Pane, sys.Result) {
	return listPanes(ctx, tmux, "-a")
}

// ListSessionPanes lists the panes of tmux session id alone.
func ListSessionPanes(ctx context.Context, tmux, id string) ([]Pane, bool) {
	panes, result := listPanes(ctx, tmux, "-s", "-t", id)
	return panes, result.Code == 0
}

func listPanes(ctx context.Context, tmux string, scope ...string) ([]Pane, sys.Result) {
	args := append(append([]string{"list-panes"}, scope...), "-F", PaneFormat)
	result := sys.Run(ctx, tmux, sys.TmuxUTF8(args...), sys.Options{TimeoutMs: tmuxTimeoutMs})
	if result.Code != 0 {
		return nil, result
	}
	panes := ParsePanes(result.Stdout)
	servers := map[int]string{}
	for i, pane := range panes {
		id, ok := servers[pane.Server]
		if !ok {
			id = ServerIdentity(pane.Server)
			servers[pane.Server] = id
		}
		panes[i].ServerID = id
	}
	return panes, result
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
		pane := Pane{
			Session: parts[0], ID: parts[1], PID: pid, CursorX: x, CursorY: y,
			Dead: parts[5] == "1", InMode: parts[6] == "1", Activity: parts[7], Socket: parts[8],
		}
		if len(parts) > 9 {
			pane.Server, _ = strconv.Atoi(parts[9])
		}
		if len(parts) > 10 {
			pane.History, _ = strconv.Atoi(parts[10])
		}
		if len(parts) > 11 {
			pane.CreatedAt, _ = strconv.ParseInt(parts[11], 10, 64)
		}
		panes = append(panes, pane)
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

// CaptureDrawn is the rows around the pane's cursor with their attributes, for
// OnlyHint: the cursor's row, the one above and the one below it, as far as the
// screen has them.
func CaptureDrawn(ctx context.Context, tmux string, pane Pane) ([]string, bool) {
	first, last := strconv.Itoa(max(0, pane.CursorY-1)), strconv.Itoa(pane.CursorY+1)
	result := sys.Run(ctx, tmux, []string{"capture-pane", "-p", "-e", "-S", first, "-E", last, "-t", pane.ID}, sys.Options{TimeoutMs: tmuxTimeoutMs})
	if result.Code != 0 {
		return nil, false
	}
	return strings.Split(strings.TrimRight(result.Stdout, "\n"), "\n"), true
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
