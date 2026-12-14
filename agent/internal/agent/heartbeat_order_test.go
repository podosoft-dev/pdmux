package agent

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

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

// tmuxBeat is a heartbeat whose sessions reader gives one tmux session `$0`,
// named by the reading's number and idle since a fixed second, from the tmux
// server the spec sets, or a tmux list that timed out. The ports collector of
// the pass the spec names waits until the spec lets it go.
type tmuxBeat struct {
	mu      sync.Mutex
	server  string
	stalled bool
	reads   atomic.Int32
	passes  atomic.Int32
	holdOn  int32
	hold    chan struct{}
	release sync.Once
}

func newTmuxBeat(server string, holdOn int32) *tmuxBeat {
	return &tmuxBeat{server: server, holdOn: holdOn, hold: make(chan struct{})}
}

func (b *tmuxBeat) set(server string, stalled bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.server, b.stalled = server, stalled
}

func (b *tmuxBeat) deps() *collect.Deps {
	return &collect.Deps{
		Sessions: func(context.Context) collect.SessionReading {
			n := b.reads.Add(1)
			b.mu.Lock()
			defer b.mu.Unlock()
			if b.stalled {
				return collect.SessionReading{Sessions: []protocol.MuxSession{}, Present: true, TmuxUnknown: true, TmuxError: "tmux timed out"}
			}
			session := tmuxRow(fmt.Sprintf("read-%d", n), "$0")
			since := int64(1_785_000_000)
			session.Activity = &protocol.MuxActivity{State: "idle", Source: "hook", Since: &since}
			return collect.SessionReading{Sessions: []protocol.MuxSession{session}, Present: true, TmuxServer: b.server}
		},
		Listeners: func(context.Context) collect.ListenerReading {
			if b.passes.Add(1) == b.holdOn {
				<-b.hold
			}
			return collect.ListenerReading{Listeners: []protocol.Listener{}, Supported: true}
		},
		Now: func() int64 { return 1_785_000_000 },
	}
}

func (b *tmuxBeat) letGo() { b.release.Do(func() { close(b.hold) }) }

// upstreamActivity is upstreamOrder with each beat's session saying whether it
// carried an activity: `read-2/idle`, or `read-2/-` without one.
func upstreamActivity(h *harness) []string {
	var order []string
	for _, frame := range h.session.sent() {
		switch f := frame.(type) {
		case *protocol.HeartbeatFrame:
			name := "none"
			if len(f.Heartbeat.Sessions) > 0 {
				session := f.Heartbeat.Sessions[0]
				state := "-"
				if session.Activity != nil {
					state = session.Activity.State
				}
				name = session.Name + "/" + state
			}
			order = append(order, "beat:"+name)
		case *protocol.DispatchResultFrame:
			order = append(order, "result:"+f.Result.CommandID)
		}
	}
	return order
}

// TestHeartbeatOrderAgainstTmux drives the two rules a beat's sessions follow
// at once: no reading from before a dispatch result is sent after it, and a
// tmux list is classified (tmux_server.go) whichever reading it is.
func TestHeartbeatOrderAgainstTmux(t *testing.T) {
	old := fmt.Sprintf("100:%d", time.Now().Add(-time.Hour).Unix())
	replaced := fmt.Sprintf("200:%d", time.Now().Add(-time.Minute).Unix())

	// One plain beat, then a second whose first reading is taken before a
	// dispatch and held until `between` has run and its result is out.
	run := func(t *testing.T, before, between func(b *tmuxBeat)) (*harness, *tmuxBeat) {
		t.Helper()
		beat := newTmuxBeat(old, 2)
		h := start(t, func(options *Options) { options.HeartbeatDeps = beat.deps() })
		t.Cleanup(beat.letGo)
		h.session.send(&protocol.CollectFrame{What: protocol.CollectHeartbeat})
		waitUntil(t, "the first beat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 1 })
		before(beat)
		h.session.send(&protocol.CollectFrame{What: protocol.CollectHeartbeat})
		waitUntil(t, "the second beat to read the sessions", func() bool { return beat.reads.Load() == 2 })
		sendDispatch(h, sendID, "send")
		waitUntil(t, "the dispatch's result", func() bool { return countFrames[*protocol.DispatchResultFrame](h) == 1 })
		between(beat)
		beat.letGo()
		waitUntil(t, "the second beat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) >= 2 })
		return h, beat
	}
	collectBeat := func(h *harness, want int) {
		h.session.send(&protocol.CollectFrame{What: protocol.CollectHeartbeat})
		waitUntil(t, fmt.Sprintf("beat %d", want), func() bool { return countFrames[*protocol.HeartbeatFrame](h) >= want })
	}

	t.Run("[TC-PDAGENT-164] a re-read whose tmux list timed out carries the last list, without the activity read before the result", func(t *testing.T) {
		h, beat := run(t, func(*tmuxBeat) {}, func(b *tmuxBeat) { b.set(old, true) })
		collectBeat(h, 3) // tmux still does not answer
		beat.set(old, false)
		collectBeat(h, 4)
		// read-2 was taken before the dispatch. After its result the session is
		// still there (nothing ends), but its idle from before the prompt is not.
		want := []string{"beat:read-1/idle", "result:" + sendID, "beat:read-2/-", "beat:read-2/-", "beat:read-5/idle"}
		if got := upstreamActivity(h); !equalStrings(got, want) {
			t.Fatalf("the server received %v, want %v: a timed-out re-read must keep the session and must not send the idle read before the result", got, want)
		}
	})

	t.Run("[TC-PDAGENT-163] a tmux server change only the re-read sees still sends the beat without tmux sessions", func(t *testing.T) {
		h, _ := run(t, func(*tmuxBeat) {}, func(b *tmuxBeat) { b.set(replaced, false) })
		waitUntil(t, "the beat the held one asks for", func() bool { return countFrames[*protocol.HeartbeatFrame](h) >= 3 })
		want := []string{"beat:read-1/idle", "result:" + sendID, "beat:none", "beat:read-4/idle"}
		if got := upstreamActivity(h); !equalStrings(got, want) {
			t.Fatalf("the server received %v, want %v: the new server's $0 must follow a beat without the old $0", got, want)
		}
	})

	t.Run("[TC-PDAGENT-163] a re-read that timed out keeps the beat the first reading held back", func(t *testing.T) {
		h, beat := run(t, func(b *tmuxBeat) { b.set(replaced, false) }, func(b *tmuxBeat) { b.set(replaced, true) })
		waitUntil(t, "the beat the held one asks for", func() bool { return countFrames[*protocol.HeartbeatFrame](h) >= 3 })
		beat.set(replaced, false)
		collectBeat(h, 4)
		// read-2 named the new server and was held back; the re-read gave read-2
		// again, still the new server's, so it stays held. The beat after it
		// carries it, without the activity read before the result.
		want := []string{"beat:read-1/idle", "result:" + sendID, "beat:none", "beat:read-2/-", "beat:read-5/idle"}
		if got := upstreamActivity(h); !equalStrings(got, want) {
			t.Fatalf("the server received %v, want %v", got, want)
		}
	})
}
