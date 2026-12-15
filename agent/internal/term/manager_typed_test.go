package term

import (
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
