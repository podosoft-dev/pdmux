package agent

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// slowBeat is a heartbeat whose sessions are read at once and whose other
// collector (the ports) is held until the spec lets it go: the shape of a pass
// whose usage or service probe is slow, which the field has measured at seconds.
// Every sessions reading is numbered, so a frame says which reading it carries.
type slowBeat struct {
	reads   atomic.Int32
	hold    chan struct{}
	release sync.Once
	held    atomic.Bool
}

func newSlowBeat() *slowBeat { return &slowBeat{hold: make(chan struct{})} }

func (s *slowBeat) deps() *collect.Deps {
	return &collect.Deps{
		Sessions: func(context.Context) collect.SessionReading {
			n := s.reads.Add(1)
			session := protocol.NewMuxSession()
			session.Name = fmt.Sprintf("read-%d", n)
			id := "$1"
			session.TmuxID = &id
			since := int64(1_785_000_000)
			session.Activity = &protocol.MuxActivity{State: "idle", Source: "hook", Since: &since}
			return collect.SessionReading{Sessions: []protocol.MuxSession{session}, Present: true}
		},
		// Only the first pass is held: a later one must not wait on the spec.
		Listeners: func(context.Context) collect.ListenerReading {
			if s.held.CompareAndSwap(false, true) {
				<-s.hold
			}
			return collect.ListenerReading{Listeners: []protocol.Listener{}, Supported: true}
		},
		Now: func() int64 { return 1_785_000_000 },
	}
}

func (s *slowBeat) letGo() { s.release.Do(func() { close(s.hold) }) }

func sendDispatch(h *harness, commandID, action string) {
	h.t.Helper()
	command := protocol.NewAgentDispatch()
	command.CommandID = commandID
	command.Backend = "tmux"
	id := "$1"
	command.TmuxID = &id
	command.Action = action
	command.Text = "Plan the fix"
	command.Submit = true
	h.session.send(&protocol.DispatchFrame{Dispatch: command})
}

// upstreamOrder names the heartbeats and dispatch results in the order the
// server received them: a heartbeat by the sessions reading it carries.
func upstreamOrder(h *harness) []string {
	var order []string
	for _, frame := range h.session.sent() {
		switch f := frame.(type) {
		case *protocol.HeartbeatFrame:
			name := "none"
			if len(f.Heartbeat.Sessions) > 0 {
				name = f.Heartbeat.Sessions[0].Name
			}
			order = append(order, "beat:"+name)
		case *protocol.DispatchResultFrame:
			order = append(order, "result:"+f.Result.CommandID)
		}
	}
	return order
}

const (
	sendID   = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b"
	screenID = "0a9b8c7d-6e5f-4a3b-9c2d-1e0f9a8b7c6d"
)

// heldBeat starts a heartbeat, lets it read the sessions, and holds it on its
// slow collector while `during` runs; then lets it go and returns what reached
// the server, in order.
func heldBeat(t *testing.T, during func(h *harness)) ([]string, int32) {
	t.Helper()
	beat := newSlowBeat()
	h := start(t, func(options *Options) { options.HeartbeatDeps = beat.deps() })
	t.Cleanup(beat.letGo)
	h.session.send(&protocol.CollectFrame{What: protocol.CollectHeartbeat})
	waitUntil(t, "the beat to read the sessions", func() bool { return beat.reads.Load() == 1 })
	during(h)
	beat.letGo()
	waitUntil(t, "the beat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 1 })
	return upstreamOrder(h), beat.reads.Load()
}

func TestHeartbeatOrderAgainstDispatch(t *testing.T) {
	// The harness judges no sessions, so its dispatches are refused; that is the
	// same result frame, sent the same way, as a prompt that was typed.
	t.Run("[TC-PDAGENT-164] a heartbeat that read the sessions before a dispatch never reaches the server after its result with that reading", func(t *testing.T) {
		order, _ := heldBeat(t, func(h *harness) {
			sendDispatch(h, sendID, "send")
			waitUntil(t, "the dispatch's result", func() bool { return countFrames[*protocol.DispatchResultFrame](h) == 1 })
		})
		// Reading 1 was taken before the dispatch arrived. After its result, the
		// server may only get a reading taken after that result.
		want := []string{"result:" + sendID, "beat:read-2"}
		if !equalStrings(order, want) {
			t.Fatalf("the server received %v, want %v: a beat sent after the result carried sessions read before the dispatch", order, want)
		}
	})

	t.Run("[TC-PDAGENT-165] a beat no result overtook, or only a screen look's, keeps its one reading", func(t *testing.T) {
		order, reads := heldBeat(t, func(*harness) {})
		if want := []string{"beat:read-1"}; !equalStrings(order, want) || reads != 1 {
			t.Fatalf("with no dispatch the server received %v after %d readings, want %v after 1", order, reads, want)
		}
		order, reads = heldBeat(t, func(h *harness) {
			sendDispatch(h, screenID, "screen")
			waitUntil(t, "the look's result", func() bool { return countFrames[*protocol.DispatchResultFrame](h) == 1 })
		})
		if want := []string{"result:" + screenID, "beat:read-1"}; !equalStrings(order, want) || reads != 1 {
			t.Fatalf("around a screen look the server received %v after %d readings, want %v after 1", order, reads, want)
		}
	})
}
