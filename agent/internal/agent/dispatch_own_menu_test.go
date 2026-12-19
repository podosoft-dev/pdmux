package agent

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// ownMenuScreens are the recorded menus of a person's that read as a question.
func ownMenuScreens(t *testing.T) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join("..", "activity", "testdata", "screens", "cl353-own-*.txt"))
	if err != nil || len(files) < 12 {
		t.Fatalf("%d recorded menus: %v", len(files), err)
	}
	for i, file := range files {
		files[i] = strings.TrimSuffix(filepath.Base(file), ".txt")
	}
	return files
}

func TestDispatchKeysIntoAnOwnMenu(t *testing.T) {
	// A permission question a person answered stays the record's ask while its
	// tool runs, so a menu opened meanwhile is seen with the ask's id.
	under := func(look dispatchLook, kind string) dispatchLook {
		look.activity.Ask = dialogLook(kind, "occ-1", nil).activity.Ask
		return look
	}

	t.Run("[TC-PDAUTO-472] no key of a workflow goes into /model, /theme, /effort or /rewind, also while the record still holds a question", func(t *testing.T) {
		for _, name := range ownMenuScreens(t) {
			menu := recorded(t, "claude", name)
			if menu.state() != activity.StateWaiting {
				t.Errorf("%s reads %q: the state alone refuses it, so it proves nothing here", name, menu.state())
			}
			for _, c := range []struct{ askID, code string }{{"", "NOT_WAITING"}, {"occ-1", "ASK_CHANGED"}} {
				target := &scripted{looks: []dispatchLook{under(menu, "permission"), at(activity.StateBusy, "claude")}}
				_, err := quick().keysAsked(context.Background(), target, []string{"down", "enter"}, "", false, "claude", c.askID)
				codeIs(t, err, c.code)
				if len(target.writes) != 0 {
					t.Errorf("%s: pressed %q", name, target.writes)
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-472] an answer the AI judged finds none of its rows there either", func(t *testing.T) {
		for _, name := range ownMenuScreens(t) {
			for kind, act := range map[string]protocol.DispatchAnswer{
				"permission": {Act: "allow"}, "question": {Act: "choose", Label: ptr("sum_all")}, "plan": {Act: "approve", Approve: ptr("manual")},
			} {
				target := &scripted{looks: []dispatchLook{under(recorded(t, "claude", name), kind)}}
				_, err := quick().answer(context.Background(), target, answerOf(act.Act, func(command *protocol.AgentDispatch) { command.Answer = &act }))
				if err == nil || len(target.writes) != 0 {
					t.Errorf("%s, %s: pressed %q (%v)", name, act.Act, target.writes, err)
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-472] the CLI's own questions take keys as before", func(t *testing.T) {
		for _, name := range []string{"cl353-ask-bash", "cl353-ask-question", "cl353-ask-questions", "cl353-ask-plan", "cl353-ask-edit", "cl353-ask-mcp", "cl353-ask-fetch"} {
			target := &scripted{looks: []dispatchLook{recorded(t, "claude", name), at(activity.StateBusy, "claude")}}
			_, err := quick().keysAsked(context.Background(), target, []string{"enter"}, "", false, "claude", "")
			codeIs(t, err, "ok")
			if !slices.Equal(target.writes, []string{"key:enter"}) {
				t.Errorf("%s: pressed %q", name, target.writes)
			}
		}
		for _, name := range []string{"q-dialog", "s1-long-bash", "s3-write", "s5b-long-question", "x1-dialog"} {
			target := &scripted{looks: []dispatchLook{dialogLook("question", "occ-1", recordedDialog(t, name)), at(activity.StateBusy, "claude")}}
			_, err := quick().keysAsked(context.Background(), target, []string{"enter"}, "", false, "claude", "")
			codeIs(t, err, "ok")
		}
	})
}
