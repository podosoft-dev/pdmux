//go:build linux || darwin

package agent

import (
	"context"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestSessionsTyped(t *testing.T) {
	t.Run("[TC-PDCOORD-335] the pace counts from what a person last typed in that session, and a session that is gone has none", func(t *testing.T) {
		native, tmux, at, later := "c110bcad-fa13-440e-a3b1-7849f201ca84", "$3", int64(100), int64(200)
		one, two := protocol.NewMuxSession(), protocol.NewMuxSession()
		one.SessionID, one.Activity = &native, &protocol.MuxActivity{HumanInputAt: &at}
		two.TmuxID, two.Activity = &tmux, &protocol.MuxActivity{HumanInputAt: &later}
		sessions := []protocol.MuxSession{one, two}
		var typed sessionsTyped
		read := typed.keep(func(context.Context) collect.SessionReading { return collect.SessionReading{Sessions: sessions} })
		if got := read(context.Background()); len(got.Sessions) != 2 {
			t.Fatal("the reading changed")
		}
		asNative, asTmux := protocol.LocalSession{Backend: "native", SessionID: &native}, *tmuxSession("$3")
		if typed.at(asNative) != at || typed.at(asTmux) != later || typed.at(*tmuxSession("$4")) != 0 {
			t.Errorf("%d %d", typed.at(asNative), typed.at(asTmux))
		}
		sessions = nil
		read(context.Background())
		if typed.at(asNative) != 0 {
			t.Error("a session that is gone still has a time")
		}
	})
}
