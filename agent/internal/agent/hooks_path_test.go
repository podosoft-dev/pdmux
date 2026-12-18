package agent

import (
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestHookPathAndAccount(t *testing.T) {
	t.Run("[TC-PDAGENT-502][TC-PDAGENT-504] a path with spaces and the account reach the heartbeat as they are", func(t *testing.T) {
		found := hookLook(1, "installed")
		path := "/Users/a/Library/Application Support/pdmux-desktop/runtime/local-agent/x/pdmux-link-desk-1"
		account := "some.one"
		found.Bin, found.User = &path, &account
		got := clampHookState(found)
		if got.Bin == nil || *got.Bin != path || got.User == nil || *got.User != account {
			t.Fatalf("%v %v", got.Bin, got.User)
		}
		beat := protocol.NewHeartbeat()
		beat.HookState = &got
		data, err := protocol.EncodeUpstream(&protocol.HeartbeatFrame{Heartbeat: beat})
		if err != nil {
			t.Fatal(err)
		}
		if text := string(data); !strings.Contains(text, `"bin":"`+path+`"`) || !strings.Contains(text, `"user":"some.one"`) {
			t.Fatalf("%s", text)
		}
	})

	t.Run("[TC-PDAGENT-504] a new account is a new reading", func(t *testing.T) {
		report := &hookReport{}
		first, second := "one", "two"
		found := hookLook(1, "installed")
		found.User = &first
		if !report.store(found) {
			t.Fatal("first reading not stored")
		}
		again := hookLook(2, "installed")
		again.User = &second
		if !report.store(again) {
			t.Fatal("a changed account was not a change")
		}
	})
}
