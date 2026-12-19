package term

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func click(id string, x, y int) *protocol.TerminalMouse {
	return &protocol.TerminalMouse{Type: protocol.TermMouse, TermID: id, X: x, Y: y}
}

// ready is the pane's ready frame, nil until it was sent.
func (l *frameList) ready(id string) *protocol.TerminalReady {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, frame := range l.frames {
		if ready, ok := frame.(*protocol.TerminalReady); ok && ready.TermID == id {
			return ready
		}
	}
	return nil
}

// text is everything the pane was sent to draw.
func (l *frameList) text(id string) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var all strings.Builder
	for _, frame := range l.frames {
		switch f := frame.(type) {
		case *protocol.TerminalOutput:
			if f.TermID == id {
				all.WriteString(f.Data)
			}
		case *protocol.TerminalScreen:
			if f.TermID == id {
				all.WriteString(f.Data)
			}
		}
	}
	return all.String()
}

func takes(ready *protocol.TerminalReady) bool { return ready.Mouse != nil && *ready.Mouse }

// readsBytes asks for the mouse without SGR and prints the twelve bytes it reads then.
const readsBytes = `stty raw -echo; printf '\033[?1000hasking'; dd bs=1 count=12 2>/dev/null | od -An -v -tx1 | tr -d ' \n'; sleep 30`

func TestMouseFrame(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the programs are shell scripts, and a Windows console asks its terminal for SGR")
	}
	spawn := func(cols, rows int) (Process, error) {
		return Spawn(Spec{File: "/bin/sh", Args: []string{"-c", readsBytes}, Cols: cols, Rows: rows})
	}
	clicks := func(t *testing.T, manager *Manager, frames *frameList) {
		t.Helper()
		waitFor(t, 5*time.Second, "the program", func() bool { return strings.Contains(frames.text("t"), "asking") })
		if ready := frames.ready("t"); ready == nil || !takes(ready) {
			t.Fatalf("the pane does not offer the frame: %+v", ready)
		}
		manager.Handle(click("t", 96, 5))
		manager.Handle(click("t", 223, 5))
		waitFor(t, 5*time.Second, "the bytes", func() bool { return strings.Contains(frames.text("t"), "1b5b4d2080251b5b4d20ff25") })
	}

	t.Run("[TC-PDTERM-280][TC-PDTERM-281] a program in a plain shell reads the bytes of columns 96 and 223", func(t *testing.T) {
		frames := &frameList{}
		manager := NewManager(Options{Send: frames.receive, Spawn: func(spec Spec) (Process, error) { return spawn(spec.Cols, spec.Rows) }})
		defer manager.CloseAll()
		manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t", Target: protocol.TerminalTarget{Kind: protocol.TerminalShell, Cols: 230, Rows: 40}})
		clicks(t, manager, frames)
	})

	t.Run("[TC-PDTERM-280][TC-PDTERM-281] a program in a native session reads the same bytes", func(t *testing.T) {
		root := t.TempDir()
		ctx, cancel := context.WithCancel(context.Background())
		finished := make(chan struct{})
		defer func() { cancel(); <-finished }()
		go func() {
			defer close(finished)
			_ = session.Serve(ctx, root, "test", func(cols, rows int, _ string) (session.Process, error) { return spawn(cols, rows) })
		}()
		client := &session.Client{Root: root}
		waitFor(t, 5*time.Second, "engine ready", func() bool {
			_, err := client.Request(ctx, session.Request{Action: "ping"})
			return err == nil
		})
		frames := &frameList{}
		manager := NewManager(Options{Native: client, Send: frames.receive})
		defer manager.CloseAll()
		manager.Handle(openMouseSession())
		clicks(t, manager, frames)
	})

	t.Run("[TC-PDTERM-280] a click is a use of a plain shell, and a report out of range is none", func(t *testing.T) {
		p := openPane(t, shellTarget(), Options{})
		p.manager.Handle(click("t", 224, 5))
		p.manager.Handle(click("t", 5, 0))
		p.manager.Handle(&protocol.TerminalMouse{Type: protocol.TermMouse, TermID: "t", Button: 64, X: 5, Y: 5})
		if written, _, _ := p.pty.state(); len(written) != 1 || written[0] != "\x1b[M`%%" {
			t.Fatalf("the program read %q", written)
		}
		if p.manager.lookup("t").usedAt.Load() != nil {
			t.Fatal("the wheel counted as a use")
		}
		p.manager.Handle(click("t", 100, 5))
		if p.manager.lookup("t").usedAt.Load() == nil {
			t.Fatal("a click did not count as a use")
		}
	})

	t.Run("[TC-PDTERM-282] a tmux pane does not offer the frame, and one that comes is not written", func(t *testing.T) {
		name := "work"
		p := openPane(t, sessionTarget(&name), Options{})
		if ready := p.frames.ready("t"); ready == nil || ready.Mouse != nil {
			t.Fatalf("ready %+v", ready)
		}
		p.manager.Handle(click("t", 96, 5))
		if written, _, _ := p.pty.state(); len(written) != 0 {
			t.Fatalf("tmux read %q", written)
		}
	})

	// Engines outlive agent updates. The replies are the ones an engine from before the frame sends.
	t.Run("[TC-PDTERM-282] an older engine is never sent the report, and its pane stays open", func(t *testing.T) {
		root, err := os.MkdirTemp("", "old") // a socket path has room for about 100 bytes
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(root)
		address := filepath.Join(root, "s")
		listener, err := net.Listen("unix", address)
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		const info = `{"cols":80,"rows":24,"id":"11111111-2222-4333-8444-555555555555","name":"work","attached":1,"pid":1}`
		asked := make(chan session.Request, 16)
		go func() {
			for {
				connection, err := listener.Accept()
				if err != nil {
					return
				}
				go func() {
					defer connection.Close()
					for lines := bufio.NewScanner(connection); lines.Scan(); {
						var request session.Request
						_ = json.Unmarshal(lines.Bytes(), &request)
						switch request.Action {
						case "list":
							_, _ = connection.Write([]byte(`{"protocol":1,"type":"result","sessions":[` + info + `]}` + "\n"))
							return
						case "attach":
							_, _ = connection.Write([]byte(`{"protocol":1,"type":"ready","version":"0.1.50","info":` + info + `}` + "\n"))
						default:
							asked <- request
						}
					}
				}()
			}
		}()
		endpoint, _ := json.Marshal(map[string]any{"protocol": 1, "address": address, "secret": strings.Repeat("0", 64), "version": "0.1.50"})
		if err := os.WriteFile(filepath.Join(root, "endpoint.json"), endpoint, 0o600); err != nil {
			t.Fatal(err)
		}
		frames := &frameList{}
		manager := NewManager(Options{Native: &session.Client{Root: root}, Send: frames.receive})
		defer manager.CloseAll()
		manager.Handle(openMouseSession())
		if ready := frames.ready("t"); ready == nil || ready.Mouse != nil {
			t.Fatalf("ready %+v", ready)
		}
		manager.Handle(click("t", 96, 5))
		manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "t", Data: "x"})
		select {
		case request := <-asked:
			if request.Action != "input" || request.Data != "x" {
				t.Fatalf("the engine was asked %+v", request)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("the key did not arrive")
		}
	})
}

func openMouseSession() *protocol.TerminalOpen {
	backend, intent, name := "native", "ensure", "work"
	return &protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t", Target: protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &backend, Intent: &intent, Session: &name, Cols: 230, Rows: 40}}
}
