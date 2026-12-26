//go:build linux || darwin

package agent

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestCodexWake(t *testing.T) {
	t.Run("[TC-PDCOORD-391] the first heartbeat after each welcome wakes the Codex pass once, and one wake at most is pending", func(t *testing.T) {
		h := start(t, nil)
		beats := func() (n int) {
			for _, frame := range h.session.sent() {
				if _, ok := frame.(*protocol.HeartbeatFrame); ok {
					n++
				}
			}
			return n
		}
		woken := func() bool {
			select {
			case <-h.agent.codexWake:
				return true
			default:
				return false
			}
		}
		if woken() {
			t.Fatal("woken before a welcome")
		}
		h.welcome(nil)
		waitUntil(t, "the wake", func() bool { return len(h.agent.codexWake) == 1 })
		waitUntil(t, "its heartbeat", func() bool { return beats() > 0 })
		if !woken() {
			t.Fatal("no wake")
		}
		seen := beats()
		waitUntil(t, "a later heartbeat", func() bool { h.agent.runHeartbeat(context.Background()); return beats() > seen })
		if woken() {
			t.Error("a later heartbeat woke it")
		}
		// A connection that flaps with nobody taking the wake leaves one.
		for range 2 {
			h.reconnect()
			h.welcome(nil)
			waitUntil(t, "the beat of this welcome", func() bool { return beats() > 0 && !h.agent.codexDue.Load() && len(h.agent.codexWake) == 1 })
		}
		if !woken() || woken() {
			t.Error("want exactly one wake pending")
		}
	})

	t.Run("[TC-PDCOORD-391] a wake runs a pass without waiting for the ticker", func(t *testing.T) {
		const native, thread = "c110bcad-fa13-440e-a3b1-7849f201ca84", "01a2b054-9de3-7480-8d4f-aebb8ca724be"
		a := &Agent{codexWake: make(chan struct{}, 1)}
		codex, conversation, id := "codex", protocol.MuxConversation{ID: thread}, native
		a.typed.note([]protocol.MuxSession{{SessionID: &id, Activity: &protocol.MuxActivity{State: activity.StateIdle, Profile: &codex, Conversation: &conversation}}})
		looked := make(chan string, 1)
		queue := &codexQueue{conn: func() uint64 { return 1 }, now: time.Now, at: func(_ context.Context, idle codexIdle) (codexTerminal, bool) {
			looked <- idle.conversation
			return codexTerminal{}, false
		}}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); a.passCodexQueue(ctx, queue, time.Hour) }()
		a.codexDue.Store(true)
		a.wakeCodexQueue()
		select {
		case got := <-looked:
			if got != thread {
				t.Errorf("looked at %q", got)
			}
		case <-time.After(waitFor):
			t.Error("no pass")
		}
		cancel()
		<-done
	})

	t.Run("[TC-PDCOORD-392] a server's \"may not\" does not outlive its connection; a Codex that took no word or is too old still rests", func(t *testing.T) {
		const native, thread = "c110bcad-fa13-440e-a3b1-7849f201ca84", "01a2b054-9de3-7480-8d4f-aebb8ca724be"
		idle := codexIdle{native: native, conversation: thread}
		now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
		for _, c := range []struct {
			name, version string
			on, broken    bool
			asked         int
		}{
			{"may not", "codex-cli 0.180.0\n", false, false, 2},
			{"took no word", "codex-cli 0.180.0\n", true, true, 1},
			{"too old", "codex-cli 0.179.0\n", true, false, 0},
		} {
			store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
			if err := store.Write(activity.NativeKey(native), activity.HookRecord{Adapter: "codex", State: activity.StateIdle, PID: 777, Conversation: thread, At: now.UnixMilli()}); err != nil {
				t.Fatal(err)
			}
			conn, asked, versions := uint64(4), 0, 0
			queue := newTestCodexQueue(store, now)
			queue.conn = func() uint64 { return conn }
			queue.ask = func(context.Context, local.Request, protocol.LocalSession) local.Response {
				asked++
				at, on := now.Format(time.RFC3339), c.on
				return local.Response{Code: local.CodeOK, NoteList: &protocol.LocalNoteListResult{Unread: 1, NewestAt: &at, MayWake: &on}}
			}
			queue.run = func(_ context.Context, _, _ string, args ...string) (string, error) {
				if args[0] == "--version" {
					versions++
					return c.version, nil
				}
				if c.broken {
					return "", context.DeadlineExceeded
				}
				return "", nil
			}
			queue.tell(context.Background(), idle)
			queue.tell(context.Background(), idle)
			conn++
			queue.tell(context.Background(), idle)
			if asked != c.asked || c.asked == 0 && versions != 1 {
				t.Errorf("%s: asked %d times, its version %d", c.name, asked, versions)
			}
		}
	})
}

// newTestCodexQueue is a queue over one Codex, process 777, that shows its conversation.
func newTestCodexQueue(store *activity.HookStore, now time.Time) *codexQueue {
	return &codexQueue{
		store: store, versions: map[string]string{}, rests: map[string]time.Time{},
		at: func(ctx context.Context, idle codexIdle) (codexTerminal, bool) {
			return codexKey(ctx, store, idle)
		},
		shows:   func(context.Context, codexIdle, codexTerminal) bool { return true },
		program: func(int) string { return "" },
		env:     func(int, string) (string, bool) { return "", true },
		argv:    func(int) []string { return []string{"/opt/codex/codex"} },
		find: func(context.Context, int) (protocol.LocalSession, bool, bool) {
			id := "c110bcad-fa13-440e-a3b1-7849f201ca84"
			return protocol.LocalSession{Backend: "native", SessionID: &id}, true, true
		},
		wakes:  local.NoteWakes,
		own:    func(string) func() { return func() {} },
		now:    func() time.Time { return now },
		logger: log.New(log.Options{}),
	}
}
