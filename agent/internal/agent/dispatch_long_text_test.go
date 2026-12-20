package agent

import (
	"context"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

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
// cl353-draft-above and the one after its Enter); the box at 110 columns and 30 rows has an
// older prompt above it.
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
	long, echoBox := string([]rune(wide.String())[:799])+".", recorded(t, "claude", "cl353-draft-above-110")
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
		{"[TC-PDAUTO-516] the same under an older prompt", long, "ok", echoBox, []dispatchLook{taken}, []string{long, "\r"}},
		{"[TC-PDAUTO-516] an Enter the CLI dropped is pressed again while the text's end still shows", prompt, "ok", box, []dispatchLook{box, taken}, []string{prompt, "\r", "\r"}},
		{"[TC-PDAUTO-517] another text's end shows: Enter is not pressed", other, "PASTE_UNCONFIRMED", box, []dispatchLook{taken}, []string{other}},
		{"[TC-PDAUTO-517] the text still shows after Enter: it is not reported as sent", prompt, "SUBMIT_UNCONFIRMED", box, []dispatchLook{box}, []string{prompt, "\r", "\r"}},
		{"[TC-PDAUTO-517] the same under an older prompt", long, "SUBMIT_UNCONFIRMED", echoBox, []dispatchLook{echoBox}, []string{long, "\r", "\r"}},
		{"[TC-PDAUTO-517] Enter was not taken and a person typed on: it is not reported as sent, and Enter is not pressed again", prompt, "SUBMIT_UNCONFIRMED", box, []dispatchLook{typed}, []string{prompt, "\r"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if box.state() != activity.StateDraft || typed.state() != activity.StateDraft || echoBox.state() != activity.StateDraft {
				t.Fatalf("the recorded boxes read %s, %s and %s: these are not the looks meant", box.state(), typed.state(), echoBox.state())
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

// TestDispatchOverAHiddenText: a long text somebody left in the input box, whose first rows
// the box has out of sight, with an older prompt above it or none.
func TestDispatchOverAHiddenText(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("..", "activity", "testdata", "screens", "cl353-draft-above*.txt"))
	if err != nil || len(files) < 11 {
		t.Fatalf("%d recorded screens: %v", len(files), err)
	}
	t.Run("[TC-PDAUTO-594] no dispatch types over it", func(t *testing.T) {
		for _, file := range files {
			name := strings.TrimSuffix(filepath.Base(file), ".txt")
			if name == "cl353-draft-above-taken" {
				continue // the box is empty again there
			}
			look := recorded(t, "claude", name)
			for what, dispatch := range map[string]func(dispatcher, dispatchTarget) error{
				"a prompt": func(d dispatcher, target dispatchTarget) error {
					_, err := d.send(context.Background(), target, "hello", true)
					return err
				},
				"a start": func(d dispatcher, target dispatchTarget) error {
					_, err := d.start(context.Background(), target, "claude", "", "", "default", "", startConsent{})
					return err
				},
				"a stop key": func(d dispatcher, target dispatchTarget) error {
					_, err := d.interrupt(context.Background(), target, "claude", true)
					return err
				},
				"the words of a refusal": func(d dispatcher, target dispatchTarget) error {
					_, err := d.answerRefused(context.Background(), target, dispatchLook{}, "use another file", func(dispatchLook) bool { return false })
					return err
				},
			} {
				target := &scripted{looks: []dispatchLook{look}}
				err := dispatch(quick(), target)
				if len(target.writes) != 0 || (err == nil) != (what == "a stop key") {
					t.Errorf("%s over %s: wrote %q, %v", what, name, target.writes, err)
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-594] a paste that shows bit by bit is waited for, and Enter goes in once its end shows", func(t *testing.T) {
		var words strings.Builder
		for i := range 50 {
			fmt.Fprintf(&words, " word%03d", i)
		}
		prompt := strings.TrimSpace(words.String()) + "."
		idle, box, taken := recorded(t, "claude", "cl353-idle-50"), recorded(t, "claude", "cl353-draft-above"), recorded(t, "claude", "cl353-draft-above-taken")
		half := box
		half.screen.Lines = slices.Clone(box.screen.Lines)
		half.screen.Lines[half.screen.CursorY] = "  word048"
		half.screen.CursorX = 9
		target := &scripted{looks: []dispatchLook{idle, half, half, box, taken}}
		_, err := quick().send(context.Background(), target, prompt, true)
		codeIs(t, err, "ok")
		if !slices.Equal(target.writes, []string{prompt, "\r"}) {
			t.Fatalf("wrote %q", target.writes)
		}
	})

	t.Run("[TC-PDAUTO-594] a stop key that puts a long prompt back says that the box holds it, and not of another text there", func(t *testing.T) {
		box := recorded(t, "claude", "cl353-draft-above")
		box.key = refusedKey
		var words strings.Builder
		for i := range 50 {
			fmt.Fprintf(&words, " word%03d", i)
		}
		for text, want := range map[string]bool{strings.TrimSpace(words.String()) + ".": true, "Read this. " + strings.Repeat("and that ", 9) + strings.TrimSpace(words.String()) + ".": false, "hello": false} {
			d := quick()
			d.observer = activity.NewObserver(activity.Options{Now: time.Now, TranscriptRoots: []string{}})
			d.observer.NoteSent(refusedKey, text)
			busy := at("busy", "claude")
			busy.key = refusedKey
			seen, err := d.interrupt(context.Background(), &scripted{looks: []dispatchLook{busy, box}}, "claude", true)
			codeIs(t, err, "ok")
			if same := seen.activity.DraftIsLastSent; same == nil || *same != want {
				t.Errorf("after %q: %v, want %v", text, same, want)
			}
		}
	})
}
