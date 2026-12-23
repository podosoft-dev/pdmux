package term

import (
	"context"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// endRig is a manager in front of an engine, for the ends a server asks for.
type endRig struct {
	client  *session.Client
	manager *Manager
	results chan *protocol.TerminalSessionResult
}

func newEndRig(t *testing.T, client *session.Client) *endRig {
	t.Helper()
	rig := &endRig{client: client, results: make(chan *protocol.TerminalSessionResult, 4)}
	rig.manager = NewManager(Options{Native: client, Send: func(frame protocol.TerminalServerFrame) {
		if result, ok := frame.(*protocol.TerminalSessionResult); ok {
			rig.results <- result
		}
	}})
	t.Cleanup(rig.manager.CloseAll)
	return rig
}

func (r *endRig) open(t *testing.T, name string) *session.Attachment {
	t.Helper()
	viewer, err := r.client.Attach(context.Background(), session.Request{Action: "create", Name: name, Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(viewer.Close)
	return viewer
}

// end asks for the session's end and returns the error of the answer.
func (r *endRig) end(t *testing.T, id string, untyped *bool) string {
	t.Helper()
	r.manager.Handle(&protocol.TerminalSessionControl{Type: protocol.TermSessionControl, TermID: "end", SessionID: id, Action: "terminate", Untyped: untyped})
	select {
	case result := <-r.results:
		return result.Error
	case <-time.After(5 * time.Second):
		t.Fatal("no answer")
		return ""
	}
}

func (r *endRig) session(t *testing.T, id string) *session.Info {
	t.Helper()
	reply, err := r.client.Request(context.Background(), session.Request{Action: "list", Activity: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, info := range reply.Sessions {
		if info.ID == id {
			return &info
		}
	}
	return nil
}

func (r *endRig) typeIn(t *testing.T, viewer *session.Attachment) {
	t.Helper()
	if err := viewer.Send(session.Request{Action: "input", Data: "g"}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 2*time.Second, "the key to arrive", func() bool { return r.session(t, viewer.Info.ID).Activity.InputSeq > 0 })
}

func TestNativeEndUntyped(t *testing.T) {
	yes := true

	t.Run("[TC-PDAUTO-801] through the agent: typed in it goes on and says so, else it ends", func(t *testing.T) {
		client, _ := startOwnerEngine(t)
		rig := newEndRig(t, client)
		typed, untouched := rig.open(t, "typed"), rig.open(t, "untouched")
		rig.typeIn(t, typed)
		if got := rig.end(t, typed.Info.ID, &yes); got != "SESSION_TYPED" {
			t.Fatalf("typed in: %q", got)
		}
		if got := rig.end(t, untouched.Info.ID, &yes); got != "" {
			t.Fatalf("untouched: %q", got)
		}
		waitFor(t, 2*time.Second, "the untouched one to end", func() bool { return rig.session(t, untouched.Info.ID) == nil })
		if rig.session(t, typed.Info.ID) == nil {
			t.Fatal("the session somebody typed in is gone")
		}
		// One that is gone already is what was asked for, as for any end.
		if got := rig.end(t, untouched.Info.ID, &yes); got != "" {
			t.Fatalf("gone already: %q", got)
		}
	})

	t.Run("[TC-PDAUTO-805] a person's own end ends it, whatever was typed", func(t *testing.T) {
		client, _ := startOwnerEngine(t)
		rig := newEndRig(t, client)
		typed := rig.open(t, "typed")
		rig.typeIn(t, typed)
		if got := rig.end(t, typed.Info.ID, nil); got != "" {
			t.Fatalf("refused: %q", got)
		}
		waitFor(t, 2*time.Second, "it to end", func() bool { return rig.session(t, typed.Info.ID) == nil })
	})
}
