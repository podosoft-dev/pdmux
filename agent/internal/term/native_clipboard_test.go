package term

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// frameList keeps every frame the manager sends.
type frameList struct {
	mu     sync.Mutex
	frames []protocol.TerminalServerFrame
}

func (l *frameList) receive(frame protocol.TerminalServerFrame) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.frames = append(l.frames, frame)
}

func (l *frameList) clipboards() []protocol.TerminalClipboard {
	l.mu.Lock()
	defer l.mu.Unlock()
	var found []protocol.TerminalClipboard
	for _, frame := range l.frames {
		if copied, ok := frame.(*protocol.TerminalClipboard); ok {
			found = append(found, *copied)
		}
	}
	return found
}

// shows is whether a pane was sent a screen that holds text.
func (l *frameList) shows(id, text string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, frame := range l.frames {
		if screen, ok := frame.(*protocol.TerminalScreen); ok && screen.TermID == id && strings.Contains(screen.Data, text) {
			return true
		}
	}
	return false
}

func TestNativeClipboard(t *testing.T) {
	backend, create, attach, name := "native", "create", "attach", "copies"
	open := func(manager *Manager, id, intent string) {
		manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: id, Target: protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &backend, Intent: &intent, Session: &name, Cols: 80, Rows: 24}})
	}
	t.Run("[TC-PDTERM-254][TC-PDTERM-255] a copy goes out once, as a frame of the pane that was used, and into no log", func(t *testing.T) {
		const secret = "copied-secret \ud55c\n\U0001F389"
		pty := newFakePty()
		root := t.TempDir()
		ctx, cancel := context.WithCancel(context.Background())
		finished := make(chan struct{})
		defer func() { cancel(); <-finished }()
		go func() {
			defer close(finished)
			_ = session.Serve(ctx, root, "test", func(int, int, string) (session.Process, error) { return pty, nil })
		}()
		client := &session.Client{Root: root}
		waitFor(t, 5*time.Second, "engine ready", func() bool {
			_, err := client.Request(ctx, session.Request{Action: "ping"})
			return err == nil
		})
		var mu sync.Mutex
		var lines []string
		logger := log.New(log.Options{Level: log.LevelDebug, Sink: func(line string) { mu.Lock(); lines = append(lines, line); mu.Unlock() }})
		frames := &frameList{}
		manager := NewManager(Options{Native: client, Send: frames.receive, Logger: logger})
		defer manager.CloseAll()
		open(manager, "a", create)
		waitFor(t, 5*time.Second, "pane a", func() bool { return frames.shows("a", "") })
		open(manager, "b", attach)
		waitFor(t, 5*time.Second, "pane b", func() bool { return frames.shows("b", "") })
		manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "b", Data: "x"})
		waitFor(t, 5*time.Second, "the key", func() bool { written, _, _ := pty.state(); return len(written) == 1 })

		pty.emit("\x1b]52;c;" + base64.StdEncoding.EncodeToString([]byte(secret)) + "\aDONE")
		waitFor(t, 5*time.Second, "the copy", func() bool { return len(frames.clipboards()) > 0 })
		waitFor(t, 5*time.Second, "both screens", func() bool { return frames.shows("a", "DONE") && frames.shows("b", "DONE") })
		if got := frames.clipboards(); len(got) != 1 || got[0] != (protocol.TerminalClipboard{Type: protocol.TermClipboard, TermID: "b", Text: secret}) {
			t.Fatalf("clipboard frames %+v", got)
		}
		mu.Lock()
		defer mu.Unlock()
		if all := strings.Join(lines, "\n"); strings.Contains(all, "copied-secret") {
			t.Fatalf("the log holds the copied text:\n%s", all)
		}
	})

	// A session helper lives until its programs end, so after an update the new agent
	// still talks to helpers that answer nothing but screens. The replies are the ones
	// such a helper sends.
	t.Run("[TC-PDTERM-254] a helper from before copies shows its screens as it did", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("the fake helper listens on a Unix socket")
		}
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
		const id = "11111111-2222-4333-8444-555555555555"
		info := `{"cols":80,"rows":24,"id":"` + id + `","name":"copies","attached":1,"pid":1}`
		go func() {
			for {
				connection, err := listener.Accept()
				if err != nil {
					return
				}
				go func() {
					defer connection.Close()
					input := bufio.NewScanner(connection)
					for input.Scan() {
						var request session.Request
						if json.Unmarshal(input.Bytes(), &request) != nil {
							return
						}
						switch request.Action {
						case "attach":
							fmt.Fprintf(connection, `{"protocol":1,"type":"ready","version":"0.1.49","info":%s}`+"\n", info)
						case "list":
							fmt.Fprintf(connection, `{"protocol":1,"type":"result","version":"0.1.49","sessions":[%s]}`+"\n", info)
						case "input":
							fmt.Fprintln(connection, `{"protocol":1,"type":"screen","screen":{"alternate":false,"history":0,"data":"OLD","sequence":1,"cols":80,"rows":24,"canvasCols":80,"canvasRows":24,"x":0,"y":0,"follow":true}}`)
						default:
							fmt.Fprintln(connection, `{"protocol":1,"type":"result","version":"0.1.49"}`)
						}
					}
				}()
			}
		}()
		metadata := fmt.Sprintf(`{"protocol":1,"address":%q,"secret":%q,"version":"0.1.49"}`, address, strings.Repeat("a", 64))
		if err := os.WriteFile(filepath.Join(root, "endpoint.json"), []byte(metadata), 0o600); err != nil {
			t.Fatal(err)
		}
		frames := &frameList{}
		manager := NewManager(Options{Native: &session.Client{Root: root}, Send: frames.receive})
		defer manager.CloseAll()
		sessionID := id
		manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "a", Target: protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &backend, Intent: &attach, SessionID: &sessionID, Cols: 80, Rows: 24}})
		waitFor(t, 5*time.Second, "pane a", func() bool {
			frames.mu.Lock()
			defer frames.mu.Unlock()
			return len(frames.frames) > 0
		})
		manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "a", Data: "x"})
		waitFor(t, 5*time.Second, "a screen", func() bool { return frames.shows("a", "OLD") })
		if got := frames.clipboards(); len(got) != 0 {
			t.Fatalf("clipboard frames %+v", got)
		}
	})
}
