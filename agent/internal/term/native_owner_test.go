package term

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// ownerFrames keeps every size frame and the newest screen per pane.
type ownerFrames struct {
	mu     sync.Mutex
	sizes  map[string][]protocol.TerminalSize
	screen map[string]protocol.TerminalScreen
}

func (o *ownerFrames) receive(frame protocol.TerminalServerFrame) {
	o.mu.Lock()
	defer o.mu.Unlock()
	switch f := frame.(type) {
	case *protocol.TerminalSize:
		o.sizes[f.TermID] = append(o.sizes[f.TermID], *f)
	case *protocol.TerminalScreen:
		o.screen[f.TermID] = *f
	}
}

func (o *ownerFrames) last(id string) (protocol.TerminalSize, int) {
	o.mu.Lock()
	defer o.mu.Unlock()
	list := o.sizes[id]
	if len(list) == 0 {
		return protocol.TerminalSize{}, 0
	}
	return list[len(list)-1], len(list)
}

func startOwnerEngine(t *testing.T) (*session.Client, context.Context) {
	t.Helper()
	// Cleanups run last in, first out. The folder is made first, so it is removed after the engine has let go of its
	// lock file: Windows refuses to remove a file that is still open.
	root := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	t.Cleanup(func() {
		cancel()
		select {
		case <-finished:
		case <-time.After(5 * time.Second):
			t.Error("engine did not stop")
		}
	})
	go func() {
		defer close(finished)
		_ = session.Serve(ctx, root, "0.1.49", func(int, int, string) (session.Process, error) { return newFakePty(), nil })
	}()
	client := &session.Client{Root: root}
	waitFor(t, time.Second, "engine ready", func() bool { _, err := client.Request(ctx, session.Request{Action: "ping"}); return err == nil })
	return client, ctx
}

func TestNativeSizeOwner(t *testing.T) {
	t.Run("[TC-PDTERM-201] the agent forwards take and tells each pane the size and its owner", func(t *testing.T) {
		client, _ := startOwnerEngine(t)
		frames := &ownerFrames{sizes: map[string][]protocol.TerminalSize{}, screen: map[string]protocol.TerminalScreen{}}
		manager := NewManager(Options{Native: client, Send: frames.receive})
		defer manager.CloseAll()
		backend, create, attach, name := "native", "create", "attach", "owned"
		open := func(id, intent string, cols, rows int, passive bool) {
			target := protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &backend, Intent: &intent, Session: &name, Cols: cols, Rows: rows}
			if passive {
				target.Passive = &passive
			}
			manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: id, Target: target})
		}
		want := func(id string, cols, rows int, owner bool, why string) {
			t.Helper()
			waitFor(t, time.Second, why, func() bool {
				got, _ := frames.last(id)
				return got == protocol.TerminalSize{Type: protocol.TermSize, TermID: id, Cols: cols, Rows: rows, Owner: owner}
			})
		}
		open("a", create, 120, 40, false)
		want("a", 120, 40, true, "the creator owns")
		open("b", attach, 40, 12, false)
		want("b", 120, 40, false, "an attached pane does not")
		manager.Handle(&protocol.TerminalResize{Type: protocol.TermResize, TermID: "b", Cols: 50, Rows: 15})
		waitFor(t, time.Second, "b's own resize to reach its screen", func() bool {
			frames.mu.Lock()
			defer frames.mu.Unlock()
			return frames.screen["b"].Cols == 50
		})
		if got, count := frames.last("b"); count != 1 || got.Cols != 120 {
			t.Fatalf("a resize without take changed the size or repeated it: %+v, %d frames", got, count)
		}
		take := true
		manager.Handle(&protocol.TerminalResize{Type: protocol.TermResize, TermID: "b", Cols: 50, Rows: 15, Take: &take})
		want("b", 50, 15, true, "take")
		want("a", 50, 15, false, "the former owner is told")

		open("tool", attach, 20, 5, true)
		want("tool", 50, 15, false, "a passive pane")
		manager.Handle(&protocol.TerminalResize{Type: protocol.TermResize, TermID: "tool", Cols: 22, Rows: 6, Take: &take})
		manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "tool", Data: "typed by a tool"})
		manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "a", Data: "x"})
		want("a", 120, 40, true, "a person typing after the tool")
		for _, size := range frames.sizes["tool"] {
			if size.Owner || size.Cols == 22 {
				t.Fatalf("a passive pane owned or sized the session: %+v", frames.sizes["tool"])
			}
		}
	})

	t.Run("[TC-PDTERM-201] right after a reconnect a pane alone in a session waits", func(t *testing.T) {
		for _, reconnected := range []bool{false, true} {
			client, ctx := startOwnerEngine(t)
			// A session nobody ever owned: a tool's passive viewer made it.
			maker, err := client.Attach(ctx, session.Request{Action: "create", Name: "held", Cols: 80, Rows: 24, Passive: true, Owners: true})
			if err != nil {
				t.Fatal(err)
			}
			frames := &ownerFrames{sizes: map[string][]protocol.TerminalSize{}, screen: map[string]protocol.TerminalScreen{}}
			manager := NewManager(Options{Native: client, Send: frames.receive})
			if reconnected {
				manager.ServerConnected()
			}
			backend, attach, name := "native", "attach", "held"
			manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "p", Target: protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &backend, Intent: &attach, Session: &name, Cols: 100, Rows: 30}})
			waitFor(t, time.Second, "a size frame", func() bool { _, count := frames.last("p"); return count > 0 })
			got, _ := frames.last("p")
			if reconnected && (got.Owner || got.Cols != 80) {
				t.Fatalf("a pane alone right after a reconnect took the session: %+v", got)
			}
			if !reconnected && (!got.Owner || got.Cols != 100) {
				t.Fatalf("a pane alone in a session nobody owned did not take it: %+v", got)
			}
			manager.CloseAll()
			maker.Close()
		}
	})

	t.Run("[TC-PDTERM-201] an engine that does not say who owns gets no size frames", func(t *testing.T) {
		frames := &ownerFrames{sizes: map[string][]protocol.TerminalSize{}, screen: map[string]protocol.TerminalScreen{}}
		manager := NewManager(Options{Send: frames.receive})
		var told protocol.TerminalSize
		manager.emitScreen("old", session.Screen{Data: "x", Cols: 40, Rows: 12, CanvasCols: 120, CanvasRows: 40}, &told)
		owner := false
		for range 3 {
			manager.emitScreen("new", session.Screen{Data: "x", Cols: 40, Rows: 12, CanvasCols: 120, CanvasRows: 40, Owner: &owner}, &told)
		}
		if _, count := frames.last("old"); count != 0 {
			t.Fatalf("an engine before size owners produced %d size frames", count)
		}
		if _, count := frames.last("new"); count != 1 {
			t.Fatalf("an unchanged size was sent %d times", count)
		}
		if _, ok := frames.screen["old"]; !ok {
			t.Fatal("the screen itself was not sent")
		}
	})
}
