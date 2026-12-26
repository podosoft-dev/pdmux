package term

import (
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestManagerTypedKeys(t *testing.T) {
	t.Run("[TC-PDAGENT-369] keys typed into a tmux session reach TypedKeys with their bytes, in place of Typed", func(t *testing.T) {
		pty := newFakePty()
		var mu sync.Mutex
		var keys []string
		typed := 0
		manager := NewManager(Options{
			Which:           muxInstalled,
			Send:            func(protocol.TerminalServerFrame) {},
			Spawn:           func(Spec) (Process, error) { return pty, nil },
			FlushInterval:   time.Millisecond,
			MaxPendingBytes: 1 << 16,
			Typed: func(string, time.Time) {
				mu.Lock()
				typed++
				mu.Unlock()
			},
			TypedKeys: func(id, data string, _ time.Time) {
				mu.Lock()
				keys = append(keys, id+" "+data)
				mu.Unlock()
			},
		})
		name, id := "main", "$7"
		target := sessionTarget(&name)
		target.TmuxID = &id
		manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t1", Target: target})
		t.Cleanup(func() { pty.die(nil) })
		manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "t1", Data: "1"})
		mu.Lock()
		defer mu.Unlock()
		if len(keys) != 1 || keys[0] != "$7 1" || typed != 0 {
			t.Fatalf("keys %q, typed %d", keys, typed)
		}
	})
}

func TestManagerInput(t *testing.T) {
	t.Run("[TC-PDCOORD-343] a viewer that opens on a tmux session and all it sends is heard before the program can answer, and its process is known", func(t *testing.T) {
		pty := newFakePty()
		var heard []string
		manager := NewManager(Options{
			Which:           muxInstalled,
			Send:            func(protocol.TerminalServerFrame) {},
			Spawn:           func(Spec) (Process, error) { return pty, nil },
			FlushInterval:   time.Millisecond,
			MaxPendingBytes: 1 << 16,
			Input:           func(session, data, source string) { heard = append(heard, session+"|"+data+"|"+source) },
		})
		name, id, wheel := "main", "$7", "wheel"
		target := sessionTarget(&name)
		target.TmuxID = &id
		manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t1", Target: target})
		t.Cleanup(func() { pty.die(nil) })
		manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "t1", Data: "\x1b[<0;1;1M"})
		manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "t1", Data: "\x1b[A", Source: &wheel})
		if want := []string{"tmux:$7||", "tmux:$7|\x1b[<0;1;1M|", "tmux:$7|\x1b[A|wheel"}; !slices.Equal(heard, want) {
			t.Errorf("heard %q", heard)
		}
		if pids := manager.TmuxViewers("$7"); len(pids) != 1 || pids[0] != *pty.Pid() || len(manager.TmuxViewers("$8")) != 0 {
			t.Errorf("viewers %v", pids)
		}
	})
}
