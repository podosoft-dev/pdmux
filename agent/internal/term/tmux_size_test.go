//go:build !windows

package term

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// liveManager drives a Manager the way the agent does, with the real PTY and
// the real tmux, and keeps what each terminal sent back.
type liveManager struct {
	manager *Manager

	mu     sync.Mutex
	output map[string]*strings.Builder
	opened map[string]bool
	exited map[string]bool
	failed map[string]string
	sizes  map[string]protocol.TerminalSize
	told   map[string][]protocol.TerminalSize
}

// liveGrace is the size-owner grace these specs run with, so R5 is seen in
// well under a second. A step that checks what holds WITHIN the grace uses
// slowGrace instead, so a loaded machine cannot run the grace out first.
const (
	liveGrace = 400 * time.Millisecond
	slowGrace = 2 * time.Second
)

func newLiveManager(t *testing.T) *liveManager {
	t.Helper()
	return newLiveManagerGrace(t, liveGrace)
}

func newLiveManagerGrace(t *testing.T, grace time.Duration) *liveManager {
	t.Helper()
	l := &liveManager{output: map[string]*strings.Builder{}, opened: map[string]bool{}, exited: map[string]bool{}, failed: map[string]string{}, sizes: map[string]protocol.TerminalSize{}, told: map[string][]protocol.TerminalSize{}}
	l.manager = NewManager(Options{Send: l.receive})
	l.manager.ownerGrace = grace
	t.Cleanup(func() {
		l.manager.CloseAll()
		waitFor(t, ptyTimeout, "every viewer to exit", func() bool { return l.manager.Count() == 0 })
		// ⚠ BEFORE the private server goes and TMUX_TMPDIR is put back: a timer
		// that fired after that would run tmux against the user's own server.
		stopTmuxTimers(t, l.manager)
	})
	return l
}

// stopTmuxTimers stops every pending R5 and restore and waits for any window
// resize in flight.
func stopTmuxTimers(t *testing.T, m *Manager) {
	t.Helper()
	waitFor(t, ptyTimeout, "tmux resizes to finish", func() bool {
		m.windowMu.Lock()
		defer m.windowMu.Unlock()
		for _, st := range m.tmuxOwners {
			m.stopTmuxSettle(st)
			if st.restore != nil {
				st.restore.Stop()
				st.restore = nil
			}
			if st.applying {
				return false
			}
		}
		return true
	})
}

func (l *liveManager) receive(frame protocol.TerminalServerFrame) {
	l.mu.Lock()
	defer l.mu.Unlock()
	switch f := frame.(type) {
	case *protocol.TerminalOutput:
		if l.output[f.TermID] == nil {
			l.output[f.TermID] = &strings.Builder{}
		}
		l.output[f.TermID].WriteString(f.Data)
	case *protocol.TerminalExit:
		l.exited[f.TermID] = true
	case *protocol.TerminalError:
		l.failed[f.TermID] = f.Message
	case *protocol.TerminalSize:
		l.sizes[f.TermID] = *f
		l.told[f.TermID] = append(l.told[f.TermID], *f)
	}
}

func (l *liveManager) open(t *testing.T, termID, session string, cols, rows int) {
	t.Helper()
	l.openTarget(t, termID, session, cols, rows, false)
}

func (l *liveManager) openTarget(t *testing.T, termID, session string, cols, rows int, passive bool) {
	t.Helper()
	target := sessionTarget(&session)
	target.Cols, target.Rows = cols, rows
	if passive {
		target.Passive = &passive
	}
	l.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: termID, Target: target})
	l.mu.Lock()
	failure, failed := l.failed[termID]
	l.opened[termID] = !failed
	l.mu.Unlock()
	if failed {
		t.Fatalf("open %s: %s", termID, failure)
	}
}

func (l *liveManager) resize(termID string, cols, rows int) {
	l.manager.Handle(&protocol.TerminalResize{Type: protocol.TermResize, TermID: termID, Cols: cols, Rows: rows})
}

func (l *liveManager) take(termID string, cols, rows int) {
	take := true
	l.manager.Handle(&protocol.TerminalResize{Type: protocol.TermResize, TermID: termID, Cols: cols, Rows: rows, Take: &take})
}

func (l *liveManager) input(termID, data string) {
	l.manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: termID, Data: data})
}

// attached is whether termID was opened and has not exited. A subtest run by its
// own tag finds none of the viewers the ones before it would have opened.
func (l *liveManager) attached(termID string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.opened[termID] && !l.exited[termID]
}

func (l *liveManager) close(t *testing.T, termID string) {
	t.Helper()
	l.manager.Handle(&protocol.TerminalClose{Type: protocol.TermClose, TermID: termID})
	waitFor(t, ptyTimeout, termID+" to exit", func() bool {
		l.mu.Lock()
		defer l.mu.Unlock()
		return l.exited[termID]
	})
}

func (l *liveManager) text(termID string) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.output[termID] == nil {
		return ""
	}
	return l.output[termID].String()
}

// waitTold waits for the size frame termID was sent last to say this.
func (l *liveManager) waitTold(t *testing.T, termID string, cols, rows int, owner bool) {
	t.Helper()
	want := protocol.TerminalSize{Type: protocol.TermSize, TermID: termID, Cols: cols, Rows: rows, Owner: owner}
	var got protocol.TerminalSize
	waitFor(t, ptyTimeout, "size frame "+termID, func() bool {
		l.mu.Lock()
		defer l.mu.Unlock()
		got = l.sizes[termID]
		return got == want
	})
}

// firstTold is the first size frame termID was sent.
func (l *liveManager) firstTold(t *testing.T, termID string) protocol.TerminalSize {
	t.Helper()
	waitFor(t, ptyTimeout, "a size frame for "+termID, func() bool {
		l.mu.Lock()
		defer l.mu.Unlock()
		return len(l.told[termID]) > 0
	})
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.told[termID][0]
}

// liveSession is one session on the private server whose pane counts the
// SIGWINCH it gets, so a resize nobody asked for is counted, not guessed.
type liveSession struct {
	mux     *privateTmux
	name    string
	winches string
}

func newLiveSession(t *testing.T, mux *privateTmux, name string, cols, rows int, configuration ...string) *liveSession {
	t.Helper()
	winches := filepath.Join(mux.root, name+".winch")
	if err := os.WriteFile(winches, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// The trap runs between two short sleeps, so two signals inside one sleep
	// count once: a count of 0 is exact, a count of 1 is "at least one".
	program := "trap 'echo w >> " + winches + "' WINCH; while :; do sleep 0.02; done"
	args := append(configuration, "new-session", "-d", "-s", name, "-x", strconv.Itoa(cols), "-y", strconv.Itoa(rows), "sh", "-c", program)
	mux.run(t, args...)
	return &liveSession{mux: mux, name: name, winches: winches}
}

func (s *liveSession) size(t *testing.T) string {
	return s.mux.run(t, "display-message", "-p", "-t", "="+s.name+":", "#{window_width}x#{window_height}")
}

func (s *liveSession) count(t *testing.T) int {
	data, err := os.ReadFile(s.winches)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(data), "w")
}

// want checks the window size and the SIGWINCH count. It waits for the size
// and the count, then waits past tmux's pane resize throttle (a pane resized
// within about 250 ms of its last resize gets the next one late) before it
// counts again, so a stray resize has the time to show.
func (s *liveSession) want(t *testing.T, size string, winches int, why string) {
	t.Helper()
	var got string
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if got = s.size(t); got == size {
			break
		}
	}
	if got != size {
		t.Fatalf("%s: the window is %s, want %s", why, got, size)
	}
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline) && s.count(t) < winches; time.Sleep(10 * time.Millisecond) {
	}
	time.Sleep(400 * time.Millisecond)
	if n := s.count(t); n != winches {
		t.Fatalf("%s: the program got %d SIGWINCH, want %d", why, n, winches)
	}
}

func (s *liveSession) clients(t *testing.T) []string {
	return strings.Fields(s.mux.run(t, "list-clients", "-t", "="+s.name, "-F", "#{client_width}x#{client_height}"))
}

func (s *liveSession) policy(t *testing.T) (string, string) {
	return s.mux.run(t, "show-options", "-w", "-q", "-v", "-t", "="+s.name+":", "window-size"),
		s.mux.run(t, "show-options", "-w", "-q", "-v", "-t", "="+s.name+":", "@pdmux-window-size")
}

func (s *liveSession) waitPolicy(t *testing.T, size, marker string) {
	t.Helper()
	var got, gotMarker string
	for deadline := time.Now().Add(ptyTimeout); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if got, gotMarker = s.policy(t); got == size && gotMarker == marker {
			return
		}
	}
	t.Fatalf("local window-size %q and marker %q, want %q and %q", got, gotMarker, size, marker)
}

// directClient is a person's own tmux client on the same session.
func directClient(t *testing.T, mux *privateTmux, session string, cols, rows int) Process {
	t.Helper()
	process, err := Spawn(Spec{File: mux.binary, Args: []string{"-S", mux.socket, "attach", "-t", "=" + session}, Cols: cols, Rows: rows})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(process.Kill)
	return process
}

// Exercise actual tmux clients and kernel PTY resizes through the Manager, not
// a mock of argv. Every command reaches only the private server.
func TestTmuxSharedWindowSize(t *testing.T) {
	mux := newPrivateTmux(t)
	if !tmuxModern(mux.run(t, "-V")) {
		t.Skip("size owners need tmux 2.9 or later")
	}
	configuration := filepath.Join(mux.root, "tmux.conf")
	// smallest: without the pin, any smaller client shrinks the window at once.
	if err := os.WriteFile(configuration, []byte("set -g window-size smallest\nset -g status off\nset -g default-shell /bin/sh\nset -g default-command /bin/sh\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	shared := newLiveSession(t, mux, "shared", 120, 40, "-f", configuration)
	mux.run(t, "new-session", "-d", "-s", "untouched")
	panePID := mux.run(t, "display-message", "-p", "-t", "=shared:", "#{pane_pid}")
	viewers := newLiveManager(t)
	defaultsIntact := func(t *testing.T) {
		t.Helper()
		if got := mux.run(t, "show-window-options", "-gv", "window-size"); got != "smallest" {
			t.Fatalf("global window-size changed to %q", got)
		}
		// An inherited option is absent from show-window-options; the global
		// value above remains the unrelated window's effective policy.
		if got := mux.run(t, "show-window-options", "-v", "-t", "=untouched:", "window-size"); got != "" {
			t.Fatalf("unrelated window gained a window-size override: %q", got)
		}
	}

	t.Run("[TC-PDTERM-202] the windows are pinned before a client attaches, so attaching sends no SIGWINCH", func(t *testing.T) {
		viewers.openTarget(t, "tool", "shared", 90, 28, true)
		waitFor(t, ptyTimeout, "the tool's client", func() bool { return len(shared.clients(t)) == 1 })
		shared.want(t, "120x40", 0, "a smaller passive viewer attached")
		viewers.waitTold(t, "tool", 120, 40, false)
		if got, marker := shared.policy(t); got != "manual" || marker != "inherit" {
			t.Fatalf("pinned window: window-size %q, marker %q", got, marker)
		}
	})
	if t.Failed() {
		return
	}
	t.Run("[TC-PDTERM-202] R4 and R5: the only person in a session nobody owned owns it; the next one attaching changes nothing", func(t *testing.T) {
		viewers.open(t, "large", "shared", 120, 40)
		viewers.waitTold(t, "large", 120, 40, true)
		viewers.open(t, "small", "shared", 60, 18)
		waitFor(t, ptyTimeout, "three clients", func() bool { return len(shared.clients(t)) == 3 })
		viewers.waitTold(t, "small", 120, 40, false)
		shared.want(t, "120x40", 0, "a smaller viewer attached")
	})
	t.Run("[TC-PDTERM-202] R3: a resize from a viewer that does not own changes only its client", func(t *testing.T) {
		viewers.resize("small", 45, 12)
		waitFor(t, ptyTimeout, "the small client's own resize", func() bool {
			return strings.Contains(strings.Join(shared.clients(t), " "), "45x12")
		})
		shared.want(t, "120x40", 0, "the small viewer resized")
	})
	t.Run("[TC-PDTERM-202] R1: reports and a terminal's answers are not typing; a key is", func(t *testing.T) {
		viewers.input("small", "\x1b[I")
		viewers.input("small", "\x1b[O")
		// What a browser terminal answers when tmux asks a client it attaches, captured
		// from the dashboard on 2026-12-14: each new viewer took the size with these.
		for _, answer := range []string{"\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b]10;rgb:d2d2/d2d2/d2d2\x1b\\", "\x1b]11;rgb:2b2b/2b2b/2b2b\x1b\\"} {
			viewers.input("small", answer)
		}
		shared.want(t, "120x40", 0, "focus reports and the terminal's answers")
		viewers.input("small", "x")
		shared.want(t, "45x12", 1, "the small viewer typed")
		viewers.waitTold(t, "small", 45, 12, true)
		viewers.waitTold(t, "large", 45, 12, false)
		viewers.resize("large", 140, 44)
		shared.want(t, "45x12", 1, "the former owner resized")
	})
	t.Run("[TC-PDTERM-202] R2: take", func(t *testing.T) {
		viewers.take("large", 130, 42)
		shared.want(t, "130x42", 2, "the large viewer took the session")
		viewers.waitTold(t, "large", 130, 42, true)
		viewers.waitTold(t, "small", 130, 42, false)
		viewers.input("tool", "typed by a tool")
		viewers.take("tool", 30, 8)
		shared.want(t, "130x42", 2, "the passive viewer typed and took")
		viewers.waitTold(t, "tool", 130, 42, false)
	})
	t.Run("[TC-PDTERM-202] a person's own tmux client is passive while pdmux views the session", func(t *testing.T) {
		direct := directClient(t, mux, "shared", 70, 20)
		waitFor(t, ptyTimeout, "the direct client", func() bool { return len(shared.clients(t)) == 4 })
		_ = direct.Resize(50, 15)
		_ = direct.Write("y")
		shared.want(t, "130x42", 2, "a direct client attached, resized and typed")
		direct.Kill()
		waitFor(t, ptyTimeout, "the direct client to leave", func() bool { return len(shared.clients(t)) == 3 })
		shared.want(t, "130x42", 2, "a direct client left")
	})
	t.Run("[TC-PDTERM-202] R6 then R5: the owner leaving leaves the size, and the one left owns after the grace", func(t *testing.T) {
		viewers.close(t, "tool")
		viewers.close(t, "large")
		if got := shared.size(t); got != "130x42" {
			t.Fatalf("the owner leaving resized the window to %s", got)
		}
		viewers.waitTold(t, "small", 45, 12, true)
		shared.want(t, "45x12", 3, "the grace ran out")
	})
	t.Run("[TC-PDTERM-023] window policy leaves unrelated sessions and defaults intact", defaultsIntact)
	if got := mux.run(t, "display-message", "-p", "-t", "=shared:", "#{pane_pid}"); got != panePID {
		t.Fatalf("sizing replaced the running program: %s -> %s", panePID, got)
	}
	t.Run("[TC-PDTERM-023] the grace after the last viewer returns an inherited window to inheriting", func(t *testing.T) {
		if !viewers.attached("small") {
			viewers.open(t, "small", "shared", 45, 12)
			viewers.waitTold(t, "small", 45, 12, true)
		}
		viewers.close(t, "small")
		if got, _ := shared.policy(t); got != "manual" {
			t.Fatalf("the policy came back before the grace: %q", got)
		}
		shared.waitPolicy(t, "", "")
		defaultsIntact(t)
	})

	t.Run("[TC-PDTERM-202] a viewer back within the grace finds the window as it was, and owns it after the grace", func(t *testing.T) {
		if viewers.attached("small") {
			viewers.close(t, "small")
			shared.waitPolicy(t, "", "")
		}
		slow := newLiveManagerGrace(t, slowGrace)
		before := shared.count(t)
		slow.open(t, "back", "shared", 45, 12)
		slow.waitTold(t, "back", 45, 12, true)
		slow.close(t, "back")
		slow.open(t, "again", "shared", 100, 30)
		if got := slow.firstTold(t, "again"); got.Cols != 45 || got.Rows != 12 || got.Owner {
			t.Fatalf("a viewer back within the grace was first told %+v", got)
		}
		if got, _ := shared.policy(t); got != "manual" {
			t.Fatalf("the window was restored between two viewers: %q", got)
		}
		slow.waitTold(t, "again", 100, 30, true)
		shared.want(t, "100x30", before+1, "the grace ran out")
		slow.close(t, "again")
		shared.waitPolicy(t, "", "")
	})

	t.Run("[TC-PDTERM-023] the last viewer's exit restores the user's own window-size", func(t *testing.T) {
		mux.run(t, "set-option", "-w", "-t", "=shared:", "window-size", "largest")
		before := shared.count(t)
		viewers.open(t, "own", "shared", 80, 24)
		viewers.waitTold(t, "own", 80, 24, true)
		shared.want(t, "80x24", before+1, "the only viewer of a session nobody owned")
		viewers.close(t, "own")
		shared.waitPolicy(t, "largest", "")
		defaultsIntact(t)
	})

	t.Run("[TC-PDTERM-023] a marker left by a stopped agent is restored, not overwritten", func(t *testing.T) {
		// What an agent that stopped while attached leaves behind: a pinned window
		// and the user's own value in the marker.
		mux.run(t, "set-option", "-w", "-t", "=shared:", "window-size", "manual")
		mux.run(t, "set-option", "-w", "-t", "=shared:", "@pdmux-window-size", "smallest")
		viewers.open(t, "restarted", "shared", 80, 24)
		waitFor(t, ptyTimeout, "the viewer to attach", func() bool { return len(shared.clients(t)) == 1 })
		if got, marker := shared.policy(t); got != "manual" || marker != "smallest" {
			t.Fatalf("after reattaching: window-size %q, marker %q", got, marker)
		}
		viewers.close(t, "restarted")
		shared.waitPolicy(t, "smallest", "")
	})

	t.Run("[TC-PDTERM-023] a session the attach creates is owned by its creator and restored to inheriting", func(t *testing.T) {
		created := &liveSession{mux: mux, name: "created"}
		viewers.open(t, "created", "created", 80, 24)
		viewers.waitTold(t, "created", 80, 24, true)
		waitFor(t, ptyTimeout, "the created session", func() bool {
			got, marker := created.policy(t)
			return got == "manual" && marker == "inherit"
		})
		viewers.open(t, "second", "created", 100, 30)
		viewers.waitTold(t, "second", 80, 24, false)
		if got := created.size(t); got != "80x24" {
			t.Fatalf("a second viewer resized the created session to %s", got)
		}
		viewers.close(t, "second")
		viewers.close(t, "created")
		created.waitPolicy(t, "", "")
		defaultsIntact(t)
	})
}

func TestTmuxSizeOwnerRestart(t *testing.T) {
	mux := newPrivateTmux(t)
	if !tmuxModern(mux.run(t, "-V")) {
		t.Skip("size owners need tmux 2.9 or later")
	}
	configuration := filepath.Join(mux.root, "tmux.conf")
	if err := os.WriteFile(configuration, []byte("set -g window-size latest\nset -g status on\nset -g default-shell /bin/sh\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Status on: the window is a line shorter than each client.
	held := newLiveSession(t, mux, "held", 100, 29, "-f", configuration)

	t.Run("[TC-PDTERM-203] after an agent restart the session waits for the grace before anyone alone owns it", func(t *testing.T) {
		before := newLiveManager(t)
		before.manager.ownerGrace = time.Minute
		before.open(t, "first", "held", 100, 30)
		before.waitTold(t, "first", 100, 30, true)
		// The agent stops: its viewer is gone, the windows stay pinned and marked.
		before.close(t, "first")
		stopTmuxTimers(t, before.manager)
		held.want(t, "100x29", 0, "the first agent's viewer left")

		after := newLiveManagerGrace(t, slowGrace)
		after.manager.ServerConnected()
		after.open(t, "back", "held", 80, 24)
		if got := after.firstTold(t, "back"); got.Cols != 100 || got.Rows != 30 || got.Owner {
			t.Fatalf("the only viewer right after the restart was first told %+v", got)
		}
		held.want(t, "100x29", 0, "the only viewer attached right after the restart")
		after.waitTold(t, "back", 80, 24, true)
		held.want(t, "80x23", 1, "the grace ran out")
		after.close(t, "back")
		held.waitPolicy(t, "", "")
	})

	t.Run("[TC-PDTERM-203] right after a reconnect even a session nobody owned waits for the grace", func(t *testing.T) {
		fresh := newLiveSession(t, mux, "fresh", 100, 29)
		viewers := newLiveManagerGrace(t, slowGrace)
		viewers.manager.ServerConnected()
		viewers.open(t, "alone", "fresh", 80, 24)
		if got := viewers.firstTold(t, "alone"); got.Cols != 100 || got.Rows != 30 || got.Owner {
			t.Fatalf("the only viewer right after a reconnect was first told %+v", got)
		}
		viewers.waitTold(t, "alone", 80, 24, true)
		fresh.want(t, "80x23", 1, "the reconnect grace ran out")
	})

	t.Run("[TC-PDTERM-203] a session the user had pinned gets its own size back", func(t *testing.T) {
		pinnedBy := held.count(t)
		mux.run(t, "resize-window", "-t", "=held:", "-x", "90", "-y", "27")
		held.want(t, "90x27", pinnedBy+1, "the user pinned the window")
		viewers := newLiveManager(t)
		viewers.open(t, "pinned", "held", 90, 28)
		if _, marker := held.policy(t); marker != "manual:90x27" {
			t.Fatalf("the user's pinned size was recorded as %q", marker)
		}
		before := held.count(t)
		viewers.take("pinned", 70, 20)
		held.want(t, "70x19", before+1, "took")
		viewers.close(t, "pinned")
		held.waitPolicy(t, "manual", "")
		held.want(t, "90x27", before+2, "restored")
	})
}
