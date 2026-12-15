package agent

import (
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// cursorOn is lines with the dialog's cursor moved to the row whose label
// starts with label.
func cursorOn(lines []string, label string) []string {
	moved := append([]string(nil), lines...)
	for i, line := range moved {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "❯ ") && len(trimmed) > 4 && trimmed[4] >= '1' && trimmed[4] <= '9' {
			moved[i] = strings.Replace(line, "❯ ", "  ", 1)
		}
	}
	for i, line := range moved {
		if trimmed := strings.TrimSpace(line); strings.HasPrefix(trimmed, label) {
			moved[i] = strings.Replace(line, "  "+trimmed, "❯ "+trimmed, 1)
		}
	}
	return moved
}

func TestDialogField(t *testing.T) {
	answers := activity.Builtin()[0].Answers
	profile := "claude"
	waiting := func(look dispatchLook) *protocol.MuxActivity {
		return &protocol.MuxActivity{State: activity.StateWaiting, Profile: &profile, Ask: look.activity.Ask}
	}
	question := dialogLook("question", "occ-1", nil)
	plan := dialogLook("plan", "occ-1", nil)
	permission := dialogLook("permission", "occ-1", nil)

	t.Run("[TC-PDAGENT-383] the cursor on the own-words row of a question or the send-back row of a plan", func(t *testing.T) {
		if !dialogField(waiting(question), answers, recordedDialog(t, "x7b-after-digit")) {
			t.Fatal("question: the cursor on its own-words row is not the field")
		}
		if !dialogField(waiting(plan), answers, cursorOn(recordedDialog(t, "x8-dialog"), "3. Tell Claude")) {
			t.Fatal("plan: the cursor on its send-back row is not the field")
		}
	})

	t.Run("[TC-PDAGENT-383] the cursor on any other row, a permission's edit row, or no question open: not the field", func(t *testing.T) {
		cases := []struct {
			name   string
			judged *protocol.MuxActivity
			lines  []string
		}{
			{"question, first row", waiting(question), recordedDialog(t, "q-dialog")},
			{"question, second row", waiting(question), recordedDialog(t, "q-after-down")},
			{"plan, first row", waiting(plan), recordedDialog(t, "x8-dialog")},
			{"permission, second row", waiting(permission), recordedDialog(t, "e1-bash-after-down")},
			{"no question open", &protocol.MuxActivity{State: activity.StateBusy, Profile: &profile, Ask: question.activity.Ask}, recordedDialog(t, "x7b-after-digit")},
		}
		for _, c := range cases {
			if dialogField(c.judged, answers, c.lines) {
				t.Errorf("%s: read as the dialog's own field", c.name)
			}
		}
	})

	t.Run("[TC-PDAGENT-383] words pasted at once into the dialog's field are an answer; elsewhere typing", func(t *testing.T) {
		start := time.Now()
		for _, field := range []bool{true, false} {
			observer := activity.NewObserver(activity.Options{Now: time.Now, TranscriptRoots: []string{}})
			noteAnswers(observer, "$1", waiting(question), false, field, start)
			typing, _ := observer.ViewerKeys("$1", "use total", start.Add(200*time.Millisecond))
			if typing == field {
				t.Errorf("field %v: the pasted words were typing %v", field, typing)
			}
		}
	})
}
