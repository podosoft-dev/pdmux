//go:build !windows

package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
)

// standInSession is the id of the one session a standInEngine has.
const standInSession = "0f0e0d0c-0b0a-4908-8706-050403020100"

// standInEngine is an engine with one session, whose facts begin with what says answers. It
// takes no key but Enter, as engines from before agent 0.1.47, and hands on what it takes.
func standInEngine(t *testing.T, says func() string) (*nativeSession.Client, chan string) {
	t.Helper()
	root := t.TempDir()
	listener, err := net.Listen("unix", filepath.Join(shortLocalDir(t), "s.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	sends := make(chan string, 16)
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(connection).ReadString('\n')
			var request nativeSession.Request
			_ = json.Unmarshal([]byte(line), &request)
			info := `{` + says() + `"id":"` + standInSession + `","name":"work","pid":1073741824,"activity":{"cursorX":2,"cursorY":1}}`
			answer := `{"protocol":1,"type":"result","version":"0.1.0-old"}`
			switch request.Action {
			case "list":
				answer = `{"protocol":1,"type":"result","version":"0.1.0-old","sessions":[` + info + `]}`
			case "tail":
				answer = `{"protocol":1,"type":"result","version":"0.1.0-old","info":` + info + `,"lines":["","❯ "]}`
			case "send":
				if request.Data == "\x03" {
					answer = `{"protocol":1,"type":"error","error":"SEND_INVALID_KEY"}`
					break
				}
				sends <- request.Data
			}
			_, _ = connection.Write([]byte(answer + "\n"))
			connection.Close()
		}
	}()
	endpoint, _ := json.Marshal(map[string]any{"protocol": nativeSession.Protocol, "address": listener.Addr().String(), "secret": strings.Repeat("0", 64), "version": "0.1.0-old"})
	if err := os.WriteFile(filepath.Join(root, "endpoint.json"), endpoint, 0o600); err != nil {
		t.Fatal(err)
	}
	return &nativeSession.Client{Root: root, Version: "0.1.0-spec"}, sends
}

// TestNativeCreated: a native session is told from the one a reboot reopens under its id.
func TestNativeCreated(t *testing.T) {
	ctx := context.Background()
	// beatOf is what a newly started agent says of the one native session there is.
	beatOf := func(t *testing.T, client *nativeSession.Client) protocol.MuxSession {
		t.Helper()
		h := start(t, func(options *Options) { options.NativeSessions = client })
		h.agent.nativeProtocol.Store(1)
		for _, session := range collect.Heartbeat(ctx, h.agent.Config(), h.agent.deps).Sessions {
			if session.SessionID != nil {
				return session
			}
		}
		t.Fatal("no native session in the beat")
		return protocol.MuxSession{}
	}

	t.Run("[TC-PDAUTO-596] the heartbeat says when a native session was created, the same second after the agent started again", func(t *testing.T) {
		client, _ := engineAt(t, t.TempDir())
		from := time.Now().Unix()
		view, err := client.Attach(ctx, nativeSession.Request{Action: "create", Name: "work", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		first := beatOf(t, client)
		if first.CreatedAt == nil || *first.CreatedAt < from || *first.CreatedAt > time.Now().Unix() {
			t.Fatalf("created at %v, want a second from %d on", first.CreatedAt, from)
		}
		waitUntil(t, "a later second", func() bool { return time.Now().Unix() > *first.CreatedAt })
		if second := beatOf(t, client); second.CreatedAt == nil || *second.CreatedAt != *first.CreatedAt {
			t.Fatalf("another agent says %v, the first said %d", second.CreatedAt, *first.CreatedAt)
		}
	})

	t.Run("[TC-PDAUTO-596] an engine that does not say when leaves the time out of the beat, and gets nothing sent for a session with one", func(t *testing.T) {
		client, sends := standInEngine(t, func() string { return "" })
		const id = standInSession
		if got := beatOf(t, client); *got.SessionID != id || got.CreatedAt != nil {
			t.Fatalf("%s created at %v, want no time", *got.SessionID, got.CreatedAt)
		}
		command := protocol.AgentDispatch{CommandID: "c", Backend: "native", SessionID: ptr(id), Action: "screen", TimeoutMs: 2000}
		if got := Dispatch(ctx, activity.NewObserver(activity.Options{}), client, command, nil); got.Code != "ok" {
			t.Errorf("without a time: %s (%s)", got.Code, got.Message)
		}
		// The server has a time for this id, so the session it means was in an engine that says.
		command.SessionCreatedAt, command.Action, command.Text = ptr(int64(1_790_000_000)), "send", "hello"
		if got := Dispatch(ctx, activity.NewObserver(activity.Options{}), client, command, nil); got.Code != "SESSION_MAY_BE_ANOTHER" || !strings.Contains(got.Message, "does not say") {
			t.Errorf("with a time: %s (%s)", got.Code, got.Message)
		}
		if len(sends) != 0 {
			t.Errorf("sent %q", <-sends)
		}
	})

	t.Run("[TC-PDCOORD-343] a key into a native session is told of before it is pressed, and not pressed when that fails", func(t *testing.T) {
		client, sends := standInEngine(t, func() string { return "" })
		var failure error
		told := 0
		n := nativeDispatch{client: client, id: standInSession, typing: func(int) error {
			if told++; len(sends) != 0 {
				t.Error("told after the key")
			}
			return failure
		}}
		for name, press := range map[string]func() error{
			"press": func() error { return n.press(ctx, dispatchLook{}, "enter") },
			"write": func() error { return n.write(ctx, dispatchLook{}, "x", false, false) },
		} {
			told, failure = 0, refuse("X", "not told")
			if err := press(); err == nil || told != 1 || len(sends) != 0 {
				t.Errorf("%s: %v, told %d times, sent %d", name, err, told, len(sends))
			}
			failure = nil
			if err := press(); err != nil || told != 2 || len(sends) != 1 {
				t.Fatalf("%s: %v, told %d times, sent %d", name, err, told, len(sends))
			}
			<-sends
		}
	})

	t.Run("[TC-PDAUTO-596] what was sent for the session before a reboot does not go into the one reopened under its id", func(t *testing.T) {
		programs := newOwnTmux(t) // for its program named claude alone
		root, state := programs.root, filepath.Join(programs.root, "state")
		contents := func(run string) string { data, _ := os.ReadFile(filepath.Join(root, run)); return string(data) }
		serve := func(read string) (*nativeSession.Client, func()) {
			argv := programs.boxProgram(filepath.Join(root, read))
			serving, cancel := context.WithCancel(ctx)
			done := make(chan struct{})
			go func() {
				defer close(done)
				_ = nativeSession.Serve(serving, state, "0.1.0-spec", func(cols, rows int, _ string) (nativeSession.Process, error) {
					return term.Spawn(term.Spec{File: argv[0], Args: argv[1:], Cols: cols, Rows: rows, Dir: root})
				})
			}()
			stop := func() { cancel(); <-done }
			t.Cleanup(stop)
			client := &nativeSession.Client{Root: state, Version: "0.1.0-spec"}
			waitUntil(t, "the engine", func() bool {
				_, err := client.Request(ctx, nativeSession.Request{Action: "ping"})
				return err == nil
			})
			return client, stop
		}
		client, stop := serve("before")
		view, err := client.Attach(ctx, nativeSession.Request{Action: "create", Name: "work", Cols: 80, Rows: 10})
		if err != nil {
			t.Fatal(err)
		}
		id, old := view.Info.ID, view.Info.CreatedAt
		view.Close()
		stop()
		// The engine recorded its session under this boot; a machine that restarted has another.
		record := filepath.Join(state, nativeSession.RestoreFile)
		data, err := os.ReadFile(record)
		if err != nil {
			t.Skipf("no restore record on this host: %v", err)
		}
		var kept map[string]any
		if err := json.Unmarshal(data, &kept); err != nil {
			t.Fatal(err)
		}
		for _, entry := range kept["entries"].([]any) {
			entry.(map[string]any)["bootId"] = "the-boot-before"
		}
		data, _ = json.Marshal(kept)
		if err := os.WriteFile(record, data, 0o600); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "the next second", func() bool { return time.Now().Unix() > old })
		client, _ = serve("after")
		view, err = client.Attach(ctx, nativeSession.Request{Action: "attach", ID: id, Cols: 80, Rows: 10})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		created := view.Info.CreatedAt
		if view.Info.ID != id || view.Info.Restored != nativeSession.RestoredReboot || created == old {
			t.Fatalf("reopened %+v of %s created at %d: this tests no id used again", view.Info, id, old)
		}
		observer := activity.NewObserver(activity.Options{})
		waitUntil(t, "the input box", func() bool {
			seen, err := nativeDispatch{client: client, observer: observer, id: id}.look(ctx)
			return err == nil && seen.state() == activity.StateIdle && seen.profile() == "claude" && seen.pgid > 0
		})
		dispatch := func(action, text string, at *int64) protocol.DispatchResult {
			command := protocol.AgentDispatch{CommandID: "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", Backend: "native", SessionID: &id, SessionCreatedAt: at, Action: action, Text: text, Submit: true, Keys: []string{"1"}, PermissionMode: "default", TimeoutMs: 1500}
			if action == "start" {
				command.Program = ptr("claude")
			}
			return Dispatch(ctx, observer, client, command, nil)
		}
		for _, action := range []string{"send", "start", "keys", "interrupt", "screen"} {
			if got := dispatch(action, "old "+action, &old); got.Code != "SESSION_MAY_BE_ANOTHER" || got.Message == "" || len(got.Lines) != 0 {
				t.Errorf("%s for the session before answered %q (%s) with %d rows", action, got.Code, got.Message, len(got.Lines))
			}
		}
		time.Sleep(300 * time.Millisecond) // a text that goes in has long arrived by then
		if got := contents("after"); got != "" {
			t.Fatalf("the session that has the id now read %q", got)
		}
		// The program shows no text it reads, so a prompt that went in is not confirmed.
		if got := dispatch("send", "same time", &created); got.Code == "SESSION_MAY_BE_ANOTHER" {
			t.Errorf("the session's own time answered %q (%s)", got.Code, got.Message)
		}
		waitUntil(t, "the prompt with the session's own time", func() bool { return contents("after") == "same time" })
		if got := dispatch("send", ", no time", nil); got.Code == "SESSION_MAY_BE_ANOTHER" {
			t.Errorf("no time answered %q (%s)", got.Code, got.Message)
		}
		waitUntil(t, "the prompt without a time", func() bool { return contents("after") == "same time, no time" })
	})

	t.Run("[TC-PDAUTO-596] after a part went in, a session made at another time is gone, not one nothing was typed into", func(t *testing.T) {
		created := "1790000000"
		client, sends := standInEngine(t, func() string { return `"createdAt":` + created + `,` })
		target := nativeDispatch{client: client, observer: activity.NewObserver(activity.Options{}), id: standInSession, made: &sessionMade{at: 1_790_000_000}}
		seen, err := target.look(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for what, put := range map[string]func() error{
			"a text": func() error { return target.write(ctx, seen, "hello", true, false) },
			"a key":  func() error { return target.press(ctx, seen, "escape") },
		} {
			created, target.made = "1790000000", &sessionMade{at: 1_790_000_000}
			if err := put(); err != nil {
				t.Fatal(err)
			}
			<-sends
			created = "1790000001"
			_, err = target.look(ctx)
			if code, _ := codeOf(err); err == nil || code != "SESSION_NOT_FOUND" {
				t.Errorf("after %s: %v", what, err)
			}
		}
	})
}
