package activity

import (
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestAskOccurrence(t *testing.T) {
	t.Run("[TC-PDAGENT-372] the same ask asked again is another occurrence with an id nobody can guess", func(t *testing.T) {
		ask := protocol.NewMuxAsk()
		ask.Kind, ask.Text = AskPermission, "./test.sh"
		update := HookUpdate{State: StateWaiting, Event: "PermissionRequest", Ask: &ask}
		first := nextRecord(HookRecord{}, false, "claude", update, 7, 1, 1, "boot")
		second := nextRecord(first, true, "claude", update, 7, 2, 2, "boot")
		if first.Ask == nil || second.Ask == nil || first.Ask.ID == nil || second.Ask.ID == nil {
			t.Fatal("an ask got no id")
		}
		if *first.Ask.ID == *second.Ask.ID {
			t.Fatalf("two occurrences share the id %q", *first.Ask.ID)
		}
		seen := map[string]bool{}
		for i := 0; i < 50; i++ {
			id := newAskOccurrence()
			if len(id) < 12 || seen[id] {
				t.Fatalf("id %q: short or repeated", id)
			}
			seen[id] = true
		}
	})
}
