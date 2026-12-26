package agent

import (
	"bufio"
	"context"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// The agent's own client of the tmux server: tmux shows the commands it ran only while some
// client is attached (inlet_tmux.go), and with every terminal closed there is none.
//
// ⚠ IT MUST CHANGE NOTHING THE PERSON SEES OR SET UP. So it is a control client that takes no
// part in the window size, and it is SUSPENDED at once: tmux does not count a suspended client as
// attached (`session_attached`, `destroy-unattached`, bells; measured with 3.4). It is held only
// while no other client is attached. Attaching still does three things, and where one of them
// matters there is no client, and what other programs type is not seen:
//
//   - it makes the session the latest one, so it takes the one that is;
//   - it clears the alert of the session's current window, and with `focus-events` it tells the
//     program there that it has the focus, which nothing takes back (measured);
//   - it runs the person's hooks for clients.
//
// It ends with the agent, however that ends: tmux drops a control client whose input is closed.

const (
	// tmuxWatchKeep is how long the client is held after the last look that needed it.
	tmuxWatchKeep = 2 * time.Minute
	// tmuxWatchReady is how long it may take to attach.
	tmuxWatchReady = time.Second
	// Between two attempts passes this long at least, and longer each time they follow closely.
	tmuxWatchRetry, tmuxWatchRetryMax = 10 * time.Second, 10 * time.Minute
)

// tmuxHooked is a hook that is set and that the client would run.
var tmuxHooked = regexp.MustCompile(`(?m)^(?:client-|after-attach-session|after-suspend-client)\S* \S`)

// tmuxHeld is a client that is attached.
type tmuxHeld struct {
	pid  int
	stop func()
	gone <-chan struct{}
}

type tmuxWatch struct {
	mu sync.Mutex
	// start attaches a client to a session; nil for no client.
	start func(ctx context.Context, session string) *tmuxHeld
	held  *tmuxHeld
	idle  *time.Timer
	// began is when the last attempt was, and wait how long the next one waits after it.
	began time.Time
	wait  time.Duration
	// refused: this tmux counts the client as attached.
	refused bool
}

// pid is the client's process, or 0.
func (w *tmuxWatch) pid() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.alive() {
		return w.held.pid
	}
	return 0
}

// alive is whether the client is attached. The caller holds mu.
func (w *tmuxWatch) alive() bool {
	if w.held == nil {
		return false
	}
	select {
	case <-w.held.gone:
		w.drop()
		return false
	default:
		return true
	}
}

// begin attaches the client where sight, which came without messages, allows it, and is whether
// it did.
func (w *tmuxWatch) begin(ctx context.Context, sight tmuxSight) bool {
	latest := ""
	for id, session := range sight.sessions {
		if len(session.clients) > 0 {
			return false
		}
		if latest == "" || session.last > sight.sessions[latest].last {
			latest = id
		}
	}
	if latest == "" || !sight.sessions[latest].watchable {
		return false
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	since := time.Since(w.began)
	if w.start == nil || w.refused || w.alive() || since < w.wait {
		return false
	}
	if since > tmuxWatchRetryMax {
		w.wait = 0
	}
	w.began, w.wait = time.Now(), min(max(tmuxWatchRetry, 2*w.wait), tmuxWatchRetryMax)
	if w.held = w.start(ctx, latest); w.held == nil {
		return false
	}
	w.idle = time.AfterFunc(tmuxWatchKeep, w.end)
	return true
}

// keep holds the client for the next look, or ends it: another one is attached, or tmux counts
// this one.
func (w *tmuxWatch) keep(sight tmuxSight) {
	others := false
	for _, session := range sight.sessions {
		others = others || len(session.clients) > 0
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.alive() {
		return
	}
	if sight.watch != "" && !slices.Contains(strings.Split(sight.watch, ","), "suspended") {
		w.refused = true
	}
	if others || w.refused {
		w.drop()
		return
	}
	w.idle.Reset(tmuxWatchKeep)
}

func (w *tmuxWatch) end() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.drop()
}

// drop lets the client go. The caller holds mu.
func (w *tmuxWatch) drop() {
	if w.held == nil {
		return
	}
	w.idle.Stop()
	w.held.stop()
	w.held = nil
}

// watchTmux attaches a suspended control client to session, nil when it cannot.
func watchTmux(ctx context.Context, session string) *tmuxHeld {
	tmux := sys.ResolveBinary("tmux", "")
	hooks := sys.Run(ctx, tmux, sys.TmuxUTF8("show-hooks", "-g", ";", "show-hooks", "-t", session), sys.Options{TimeoutMs: 2000})
	if hooks.Code != 0 || tmuxHooked.MatchString(hooks.Stdout) {
		return nil
	}
	// -E leaves the session's environment alone. A tmux before 3.2 knows no -f and refuses it all.
	command := exec.Command(tmux, "-C", "attach-session", "-E", "-t", session, "-f", "ignore-size,no-output,read-only", ";", "suspend-client")
	// tmux has the process of a client it suspends stop itself; one with a session of its own
	// goes on, and can end.
	ownSession(command)
	input, err := command.StdinPipe()
	if err != nil {
		return nil
	}
	output, err := command.StdoutPipe()
	if err != nil || command.Start() != nil {
		_ = input.Close()
		return nil
	}
	ready, gone := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(gone)
		// ⚠ WHAT IT PRINTS IS READ AWAY, NEVER KEPT OR LOGGED. Two commands end before it is ready.
		lines, ended := bufio.NewReader(output), 0
		for {
			line, _, err := lines.ReadLine()
			if err != nil {
				break
			}
			if strings.HasPrefix(string(line), "%end ") {
				if ended++; ended == 2 {
					close(ready)
				}
			}
		}
		_ = command.Wait()
	}()
	stop := func() {
		_ = input.Close()
		go func() {
			select {
			case <-gone:
			case <-time.After(2 * time.Second):
				_ = command.Process.Kill()
			}
		}()
	}
	select {
	case <-ready:
		return &tmuxHeld{pid: command.Process.Pid, stop: stop, gone: gone}
	case <-gone:
	case <-time.After(tmuxWatchReady):
	case <-ctx.Done():
	}
	stop()
	return nil
}
