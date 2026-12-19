package agent

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// longTextCLI is Claude Code with a prompt of more rows than its input box shows: what it
// shows with the text in the box, and after each Enter.
type longTextCLI struct {
	scripted
	box    dispatchLook
	enters []dispatchLook
}

func (c *longTextCLI) look(ctx context.Context) (dispatchLook, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.writes) == 0 {
		return c.looks[0], nil
	}
	if entered := len(c.writes) - 1; entered > 0 {
		return c.enters[min(entered, len(c.enters))-1], nil
	}
	return c.box, nil
}

// The screens were recorded at 58 columns and 15 rows (activity/testdata/screens,
// cl353-draft-above and the one after its Enter); the box at 110 columns and 30 rows reads
// idle, off an older prompt above it.
func TestDispatchLongText(t *testing.T) {
	var text strings.Builder
	for i := range 50 {
		fmt.Fprintf(&text, " word%03d", i)
	}
	prompt := strings.TrimSpace(text.String()) + "."
	other := strings.Replace(prompt, "word049", "word048", 1)
	idle, box, taken := recorded(t, "claude", "cl353-idle-50"), recorded(t, "claude", "cl353-draft-above"), recorded(t, "claude", "cl353-draft-above-taken")
	var wide strings.Builder
	for i := range 100 {
		fmt.Fprintf(&wide, "%d번 파일을 먼저 읽고 바뀐 것을 짧게 적어 주세요. ", i)
	}
	long, idleBox := string([]rune(wide.String())[:799])+".", recorded(t, "claude", "cl353-draft-above-110")
	typed := box
	typed.screen.Lines = slices.Clone(box.screen.Lines)
	typed.screen.Lines[typed.screen.CursorY] += "x"
	typed.screen.CursorX++

	for _, c := range []struct {
		name, text, code string
		box              dispatchLook
		enters           []dispatchLook
		writes           []string
	}{
		{"[TC-PDAUTO-516] the end of the text shows: Enter goes in once and the prompt is taken", prompt, "ok", box, []dispatchLook{taken}, []string{prompt, "\r"}},
		{"[TC-PDAUTO-516] the same where the screen reads idle meanwhile", long, "ok", idleBox, []dispatchLook{taken}, []string{long, "\r"}},
		{"[TC-PDAUTO-516] an Enter the CLI dropped is pressed again while the text's end still shows", prompt, "ok", box, []dispatchLook{box, taken}, []string{prompt, "\r", "\r"}},
		{"[TC-PDAUTO-517] another text's end shows: Enter is not pressed", other, "PASTE_UNCONFIRMED", box, []dispatchLook{taken}, []string{other}},
		{"[TC-PDAUTO-517] the text still shows after Enter: it is not reported as sent", prompt, "SUBMIT_UNCONFIRMED", box, []dispatchLook{box}, []string{prompt, "\r", "\r"}},
		{"[TC-PDAUTO-517] the same where the screen reads idle meanwhile", long, "SUBMIT_UNCONFIRMED", idleBox, []dispatchLook{idleBox}, []string{long, "\r", "\r"}},
		{"[TC-PDAUTO-517] Enter was not taken and a person typed on: it is not reported as sent, and Enter is not pressed again", prompt, "SUBMIT_UNCONFIRMED", box, []dispatchLook{typed}, []string{prompt, "\r"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if box.state() != activity.StateUnknown || typed.state() != activity.StateUnknown || idleBox.state() != activity.StateIdle {
				t.Fatalf("the recorded boxes read %s, %s and %s: these are not the looks meant", box.state(), typed.state(), idleBox.state())
			}
			target := &longTextCLI{scripted: scripted{looks: []dispatchLook{idle}}, box: c.box, enters: c.enters}
			_, err := quick().send(context.Background(), target, c.text, true)
			codeIs(t, err, c.code)
			if !slices.Equal(target.writes, c.writes) {
				t.Errorf("wrote %q, want %q", target.writes, c.writes)
			}
		})
	}
}
