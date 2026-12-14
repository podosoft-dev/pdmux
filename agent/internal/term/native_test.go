package term

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func TestNativeLateAttachment(t *testing.T) {
	t.Run("[TC-PDTERM-023] disconnect during startup cannot leak a late native viewer", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		entered, proceed := make(chan struct{}), make(chan struct{})
		root := t.TempDir()
		finished := make(chan error, 1)
		go func() {
			finished <- session.Serve(ctx, root, "test", func(int, int, string) (session.Process, error) { close(entered); <-proceed; return newFakePty(), nil })
		}()
		client := &session.Client{Root: root}
		waitFor(t, time.Second, "engine ready", func() bool { _, err := client.Request(ctx, session.Request{Action: "ping"}); return err == nil })
		manager := NewManager(Options{Native: client})
		backend, intent, name := "native", "create", "late"
		opened := make(chan struct{})
		go func() {
			defer close(opened)
			manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "late", Target: protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &backend, Intent: &intent, Session: &name, Cols: 80, Rows: 24}})
		}()
		select {
		case <-entered:
		case <-time.After(time.Second):
			t.Fatal("session did not begin spawning")
		}
		manager.CloseAll()
		close(proceed)
		select {
		case <-opened:
		case <-time.After(time.Second):
			t.Fatal("open did not return")
		}
		if manager.Count() != 0 {
			t.Fatal("late attachment survived disconnect")
		}
		waitFor(t, time.Second, "late viewer detached", func() bool {
			reply, err := client.Request(ctx, session.Request{Action: "list"})
			return err == nil && len(reply.Sessions) == 1 && reply.Sessions[0].Attached == 0
		})
		cancel()
		select {
		case err := <-finished:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(time.Second):
			t.Fatal("engine did not stop")
		}
	})
}

func TestNativeRenameControl(t *testing.T) {
	t.Run("[TC-PDUI-237] rename crosses authenticated IPC and never restarts a process", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		root := t.TempDir()
		go func() {
			_ = session.Serve(ctx, root, "test", func(int, int, string) (session.Process, error) { return newFakePty(), nil })
		}()
		client := &session.Client{Root: root}
		waitFor(t, time.Second, "engine ready", func() bool { _, err := client.Request(ctx, session.Request{Action: "ping"}); return err == nil })
		viewer, err := client.Attach(ctx, session.Request{Action: "create", Name: "old", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer viewer.Close()
		results := make(chan *protocol.TerminalSessionResult, 1)
		manager := NewManager(Options{Native: client, Send: func(frame protocol.TerminalServerFrame) {
			if result, ok := frame.(*protocol.TerminalSessionResult); ok {
				results <- result
			}
		}})
		name := "renamed"
		manager.Handle(&protocol.TerminalSessionControl{Type: protocol.TermSessionControl, TermID: "rename", SessionID: viewer.Info.ID, Action: "rename", Name: &name})
		select {
		case result := <-results:
			if result.Error != "" || result.Name == nil || *result.Name != name {
				t.Fatalf("rename failed: %+v", result)
			}
		case <-time.After(time.Second):
			t.Fatal("no rename acknowledgement")
		}
		list, err := client.Request(ctx, session.Request{Action: "list"})
		if err != nil || len(list.Sessions) != 1 || list.Sessions[0].Name != name || list.Sessions[0].ID != viewer.Info.ID || list.Sessions[0].Attached != 1 {
			t.Fatalf("changed session identity: %+v %v", list, err)
		}
	})
}

func TestNativeViewerInUse(t *testing.T) {
	// The engine is today's code either way; the version it reports decides whether
	// the agent also sizes the viewers itself, as it must for an older engine.
	// Today's engine keeps one size owner (TC-PDTERM-197..201), so where an older
	// engine sized the screen to any resize this test resizes with take, which
	// older engines read as a plain resize.
	for _, tc := range []struct {
		version    string
		legacy     bool
		wideFrames int
	}{{"0.1.36", true, 40}, {sizingEngineVersion, false, 120}} {
		t.Run("[TC-PDTERM-022] the viewer in use sets the screen size on engine "+tc.version, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			root := t.TempDir()
			go func() {
				_ = session.Serve(ctx, root, tc.version, func(int, int, string) (session.Process, error) { return newFakePty(), nil })
			}()
			client := &session.Client{Root: root}
			waitFor(t, time.Second, "engine ready", func() bool { _, err := client.Request(ctx, session.Request{Action: "ping"}); return err == nil })
			var mu sync.Mutex
			last := map[string]*protocol.TerminalScreen{}
			manager := NewManager(Options{Native: client, Send: func(frame protocol.TerminalServerFrame) {
				if screen, ok := frame.(*protocol.TerminalScreen); ok {
					mu.Lock()
					last[screen.TermID] = screen
					mu.Unlock()
				}
			}})
			defer manager.CloseAll()
			backend, create, attach, name := "native", "create", "attach", "shared"
			open := func(id, intent string, cols, rows int) {
				manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: id, Target: protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &backend, Intent: &intent, Session: &name, Cols: cols, Rows: rows}})
			}
			open("wide", create, 120, 40)
			open("narrow", attach, 40, 12)
			screen := func(id string) (int, int) {
				mu.Lock()
				defer mu.Unlock()
				if s := last[id]; s != nil {
					return s.Cols, s.CanvasCols
				}
				return 0, 0
			}
			waitFor(t, time.Second, "a watching viewer leaves the screen at the widest pane", func() bool {
				_, canvas := screen("narrow")
				return canvas == 120
			})
			manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "narrow", Data: "x"})
			waitFor(t, time.Second, "the typing viewer's width", func() bool {
				_, canvas := screen("narrow")
				cols, wideCanvas := screen("wide")
				return canvas == 40 && wideCanvas == 40 && cols == tc.wideFrames
			})
			take := true
			manager.Handle(&protocol.TerminalResize{Type: protocol.TermResize, TermID: "wide", Cols: 100, Rows: 30, Take: &take})
			waitFor(t, time.Second, "the resized viewer's width", func() bool {
				cols, canvas := screen("wide")
				return canvas == 100 && cols == 100
			})
			if !tc.legacy {
				return
			}
			manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "narrow", Data: "y"})
			waitFor(t, time.Second, "the narrow viewer typing again", func() bool {
				_, canvas := screen("wide")
				return canvas == 40
			})
			// The agent gives the remaining viewer its own size back; an older engine
			// then sizes the screen to it as the largest viewer, today's engine when
			// the grace runs out.
			manager.Close("narrow")
			waitFor(t, time.Second, "the remaining viewer gets its own size back", func() bool {
				cols, _ := screen("wide")
				return cols == 100
			})
		})
	}
}

func TestNativeTerminateEnded(t *testing.T) {
	t.Run("[TC-PDTERM-195] terminating a session that already ended succeeds", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		root := t.TempDir()
		go func() {
			_ = session.Serve(ctx, root, "test", func(int, int, string) (session.Process, error) { return newFakePty(), nil })
		}()
		client := &session.Client{Root: root}
		waitFor(t, time.Second, "engine ready", func() bool { _, err := client.Request(ctx, session.Request{Action: "ping"}); return err == nil })
		viewer, err := client.Attach(ctx, session.Request{Action: "create", Name: "gone", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer viewer.Close()
		results := make(chan *protocol.TerminalSessionResult, 2)
		manager := NewManager(Options{Native: client, Send: func(frame protocol.TerminalServerFrame) {
			if result, ok := frame.(*protocol.TerminalSessionResult); ok {
				results <- result
			}
		}})
		defer manager.CloseAll()
		// The second request finds the session already gone, as when the
		// program exited before the browser's list caught up.
		for _, id := range []string{"first", "second"} {
			manager.Handle(&protocol.TerminalSessionControl{Type: protocol.TermSessionControl, TermID: id, SessionID: viewer.Info.ID, Action: "terminate"})
			select {
			case result := <-results:
				if result.Error != "" {
					t.Fatalf("%s terminate: %+v", id, result)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("no %s acknowledgement", id)
			}
			waitFor(t, 2*time.Second, "session gone", func() bool {
				list, err := client.Request(ctx, session.Request{Action: "list"})
				return err == nil && len(list.Sessions) == 0
			})
		}
		history := "history"
		manager.Handle(&protocol.TerminalSessionControl{Type: protocol.TermSessionControl, TermID: history, SessionID: viewer.Info.ID, Action: "history"})
		select {
		case result := <-results:
			if result.Error != "SESSION_NOT_FOUND" {
				t.Fatalf("history of an ended session: %+v", result)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("no history answer")
		}
	})
}
