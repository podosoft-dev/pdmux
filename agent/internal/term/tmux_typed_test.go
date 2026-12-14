//go:build !windows

package term

import (
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// typedLog keeps what Options.Typed heard, by session `$id`.
type typedLog struct {
	mu  sync.Mutex
	ids []string
}

func (l *typedLog) typed(id string, _ time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ids = append(l.ids, id)
}

func (l *typedLog) take() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	ids := l.ids
	l.ids = nil
	return ids
}

func TestTmuxTyped(t *testing.T) {
	mux := newPrivateTmux(t)
	newLiveSession(t, mux, "typed", 100, 30)
	id := mux.run(t, "display-message", "-p", "-t", "=typed:", "#{session_id}")
	log := &typedLog{}
	viewers := newLiveManager(t)
	viewers.manager.typed = log.typed
	input := func(termID, data string, source ...string) {
		frame := &protocol.TerminalInput{Type: protocol.TermInput, TermID: termID, Data: data}
		if len(source) > 0 {
			frame.Source = &source[0]
		}
		viewers.manager.Handle(frame)
	}

	t.Run("[TC-PDAGENT-248] a key typed through a viewer is heard by the session's id, whether the viewer named it or opened it by id", func(t *testing.T) {
		viewers.open(t, "named", "typed", 100, 30)
		waitFor(t, ptyTimeout, "the viewer's client", func() bool { return len(mux.run(t, "list-clients", "-t", "=typed")) > 0 })
		log.take()
		input("named", "a")
		input("named", "\r")
		if got := log.take(); !slices.Equal(got, []string{id, id}) {
			t.Fatalf("heard %v, want %s twice", got, id)
		}
		target := sessionTarget(nil)
		target.TmuxID = &id
		target.Cols, target.Rows = 100, 30
		viewers.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "byid", Target: target})
		log.take()
		input("byid", "\x1b[A")
		if got := log.take(); !slices.Equal(got, []string{id}) {
			t.Fatalf("heard %v by id, want %s", got, id)
		}
		// A viewer whose attach creates the session hears it by the id tmux gave it.
		viewers.open(t, "creator", "made", 100, 30)
		waitFor(t, ptyTimeout, "the created session", func() bool { _, err := mux.try("has-session", "-t", "=made"); return err == nil })
		made := mux.run(t, "display-message", "-p", "-t", "=made:", "#{session_id}")
		log.take()
		input("creator", "b")
		if got := log.take(); !slices.Equal(got, []string{made}) {
			t.Fatalf("heard %v from the creator, want %s", got, made)
		}
	})

	t.Run("[TC-PDAGENT-249] looking is not typing: wheel, mouse, focus, a terminal's answers, resizing, taking the size and attaching say nothing", func(t *testing.T) {
		log.take()
		input("named", "\x1b[A", "wheel")
		input("named", "\x1b[<64;10;5M")
		input("named", "\x1b[<0;10;5M\x1b[<0;10;5m")
		input("named", "\x1b[I")
		input("named", "\x1b[O")
		input("named", "\x1b[?1;2c")
		input("named", "\x1b[>0;276;0c")
		input("named", "\x1b]10;rgb:ffff/ffff/ffff\x1b\\")
		input("named", "\x1b[12;40R")
		viewers.resize("named", 90, 25)
		viewers.take("named", 100, 30)
		viewers.openTarget(t, "passive", "typed", 80, 24, true)
		viewers.close(t, "passive")
		if got := log.take(); len(got) != 0 {
			t.Fatalf("heard %v from a viewer that only looked", got)
		}
	})
}
