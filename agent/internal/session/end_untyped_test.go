//go:build !windows

package session_test

import (
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func TestEndUntyped(t *testing.T) {
	listed := func(engine *session.Engine, id string) bool {
		for _, info := range engine.List() {
			if info.ID == id {
				return true
			}
		}
		return false
	}

	t.Run("[TC-PDAUTO-801] a shell somebody typed in after the last list goes on, and one nobody did ends", func(t *testing.T) {
		engine := session.NewEngine(factory)
		defer engine.Close()
		open := func(name string) (*session.View, string) {
			view, info, err := engine.Open(session.Request{Action: "create", Name: name, Cols: 80, Rows: 24})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(view.Close)
			return view, info.ID
		}
		view, typed := open("typed")
		_, untouched := open("untouched")
		if got := activityOf(t, engine, typed); got.InputSeq != 0 {
			t.Fatalf("typed in already: %+v", got)
		}
		// One key and no Enter: the start of a line is somebody's work too.
		if err := view.Apply(session.Request{Action: "input", Data: "g"}); err != nil {
			t.Fatal(err)
		}
		refusedWith(t, engine.EndUntyped(typed), "SESSION_TYPED")
		if err := engine.EndUntyped(untouched); err != nil {
			t.Fatal(err)
		}
		eventually(t, func() bool { return !listed(engine, untouched) })
		if !listed(engine, typed) {
			t.Fatal("the session somebody typed in is gone")
		}
		refusedWith(t, engine.EndUntyped(untouched), "SESSION_NOT_FOUND")
		// [TC-PDAUTO-805] A person's own end asks nothing.
		if err := engine.Terminate(typed); err != nil {
			t.Fatal(err)
		}
		eventually(t, func() bool { return !listed(engine, typed) })
	})

	t.Run("[TC-PDAUTO-802] what pdmux sent, and what a terminal says by itself, is nobody's typing", func(t *testing.T) {
		process := newSendProcess()
		engine, view, id := openSend(t, process)
		for _, send := range []struct {
			data  string
			paste bool
		}{{"do the work", true}, {"\r", false}} {
			if _, err := engine.Send(id, send.data, &session.SendGuard{Paste: send.paste, Pgid: 4300}); err != nil {
				t.Fatal(err)
			}
		}
		// Device attributes, a focus report, the wheel.
		for _, input := range []session.Request{{Data: "\x1b[?1;2c"}, {Data: "\x1b[I"}, {Data: "\x1b[A", Source: "wheel"}} {
			input.Action = "input"
			if err := view.Apply(input); err != nil {
				t.Fatal(err)
			}
		}
		if got := process.written(); len(got) < 2 {
			t.Fatalf("the program got nothing: %q", got)
		}
		if err := engine.EndUntyped(id); err != nil {
			t.Fatalf("automated input kept the session: %v", err)
		}
		eventually(t, func() bool { return !listed(engine, id) })
	})
}
