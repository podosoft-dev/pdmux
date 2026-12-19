//go:build !windows

package agent

import (
	"context"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

// lookAt sends a `screen` dispatch for a session and waits for its answer:
// whatever it answers, the session was named.
func lookAt(h *harness, backend, id string) {
	h.t.Helper()
	before := countFrames[*protocol.DispatchResultFrame](h)
	command := protocol.NewAgentDispatch()
	command.CommandID = "6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e"
	command.Backend = backend
	if backend == "native" {
		command.SessionID = &id
	} else {
		command.TmuxID = &id
	}
	command.Action = "screen"
	h.session.send(&protocol.DispatchFrame{Dispatch: command})
	waitUntil(h.t, "the look's answer", func() bool { return countFrames[*protocol.DispatchResultFrame](h) > before })
}

// keyBeat types one key into a terminal, past the early beat's minimum gap so
// that gap does not hold the beat back, and says whether a heartbeat came
// within 1.5 s, and when.
func keyBeat(h *harness, termID string) (time.Duration, bool) {
	h.t.Helper()
	time.Sleep(minEarlyGap + 500*time.Millisecond)
	before := countFrames[*protocol.HeartbeatFrame](h)
	typed := time.Now()
	h.session.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalInput{Type: protocol.TermInput, TermID: termID, Data: "y"}})
	for time.Since(typed) < 1500*time.Millisecond {
		if countFrames[*protocol.HeartbeatFrame](h) > before {
			return time.Since(typed), true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return time.Since(typed), false
}

// A key typed into a native session through the agent's viewer
// brings the heartbeat forward once a dispatch named that session, and not
// before. The native engine stamps the key itself; the viewer tells the agent
// by the session's id.
func TestNativeTypedBeat(t *testing.T) {
	t.Run("[TC-PDAGENT-290] a key typed into a native session through the agent's viewer brings the heartbeat forward once a dispatch named it, not before", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		root := t.TempDir()
		program := newFakePty()
		go func() {
			_ = nativeSession.Serve(ctx, root, "0.1.0-spec", func(int, int, string) (nativeSession.Process, error) { return program, nil })
		}()
		client := &nativeSession.Client{Root: root, Version: "0.1.0-spec"}
		waitUntil(t, "the helper", func() bool {
			_, err := client.Request(ctx, nativeSession.Request{Action: "ping"})
			return err == nil
		})
		attachment, err := client.Attach(ctx, nativeSession.Request{Action: "create", Name: "typed", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer attachment.Close()
		id := attachment.Info.ID

		h := start(t, func(options *Options) { options.NativeSessions = client })
		h.session.send(&protocol.WelcomeFrame{HostID: testHostID, Config: testConfig(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 }), ServerVersion: "0.1.0-spec", TerminalScreenProtocol: 1})
		waitUntil(t, "the first heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) > 0 })
		backend, name := "native", "typed"
		target := protocol.NewTerminalTarget()
		target.Kind, target.Backend, target.Session, target.SessionID = protocol.TerminalSession, &backend, &name, &id
		target.Cols, target.Rows = 80, 24
		h.session.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "n1", Target: target}})
		waitUntil(t, "the native terminal to open", func() bool { return h.agent.terminals.Count() == 1 })

		if _, beat := keyBeat(h, "n1"); beat {
			t.Fatal("a key in a native session no dispatch named brought a heartbeat forward")
		}
		lookAt(h, "native", id)
		if took, beat := keyBeat(h, "n1"); !beat || took > time.Second {
			t.Fatalf("the heartbeat came %v after the key (one came: %v)", took, beat)
		}
	})
}

// [TC-PDAGENT-289] A session a dispatch named keeps the early beat for as long
// as the tool record keeps the dispatch's mark, and no longer.
func TestDispatchedSessions(t *testing.T) {
	var d dispatchedSessions
	at := time.Unix(1_785_000_000, 0)
	if d.named("tmux:$1", at) {
		t.Fatal("named before any dispatch")
	}
	d.note("tmux:$1", at)
	if !d.named("tmux:$1", at.Add(dispatchedFor-time.Second)) || d.named("native:$1", at) {
		t.Fatal("the session a dispatch named, by its backend")
	}
	if d.named("tmux:$1", at.Add(dispatchedFor)) {
		t.Fatal("still named after dispatchedFor")
	}
	d.note("tmux:$2", at.Add(dispatchedFor))
	if len(d.at) != 1 {
		t.Fatalf("an old session was kept: %v", d.at)
	}
}
