package agent

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// rowTape is Claude Code 2.1.353 with a question that is open before and after: what it
// showed with the cursor on a row, with the text typed there, and after Enter. The three were
// recorded one after the other (testdata/rows, 2026-12-20).
type rowTape struct {
	ask                   *protocol.MuxAsk
	asked, typed, entered activity.Screen
	writes                []string
	pasted, submitted     bool
	// leftTo is what the screen shows from the Left key on, when that is another one.
	leftTo *activity.Screen
}

func (r *rowTape) look(context.Context) (dispatchLook, error) {
	look := at(activity.StateWaiting, "claude")
	look.paste, look.activity.Ask, look.screen = true, r.ask, r.asked
	switch {
	case r.submitted:
		look.screen = r.entered
	case r.pasted:
		look.screen = r.typed
	}
	return look, nil
}

func (r *rowTape) write(_ context.Context, _ dispatchLook, text string, paste, _ bool) error {
	r.writes = append(r.writes, text)
	r.pasted, r.submitted = r.pasted || paste, r.submitted || !paste
	return nil
}

func (r *rowTape) press(_ context.Context, _ dispatchLook, key string) error {
	r.writes = append(r.writes, "key:"+key)
	if key == "left" && r.leftTo != nil {
		r.typed = *r.leftTo
	}
	return nil
}

func (r *rowTape) clear(context.Context) (dispatchLook, error) {
	return dispatchLook{}, refuse("NOT_SHELL", "not a shell")
}

// rowScreens reads the three screens of a recording.
func rowScreens(t *testing.T, name string) (screens [3]activity.Screen) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "rows", name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	at := -1
	for _, line := range strings.Split(strings.TrimSuffix(string(data), "\n"), "\n") {
		if strings.HasPrefix(line, "# cursor ") {
			at++
			if _, err := fmt.Sscanf(line, "# cursor %d %d", &screens[at].CursorX, &screens[at].CursorY); err != nil {
				t.Fatal(name, err)
			}
			continue
		}
		screens[at].Lines = append(screens[at].Lines, line)
	}
	if at != 2 {
		t.Fatalf("%s has %d screens", name, at+1)
	}
	return screens
}

func tapeOf(t *testing.T, name string, ask *protocol.MuxAsk) *rowTape {
	t.Helper()
	screens := rowScreens(t, name)
	return &rowTape{ask: ask, asked: screens[0], typed: screens[1], entered: screens[2]}
}

// questionsOf is the ask the CLI's hook reports for questions; those that start with a star
// take several answers.
func questionsOf(texts ...string) *protocol.MuxAsk {
	ask, id := protocol.NewMuxAsk(), "occ-1"
	ask.Kind, ask.ID = activity.AskQuestion, &id
	for _, text := range texts {
		text, several := strings.CutPrefix(text, "*")
		ask.Questions = append(ask.Questions, protocol.MuxAskQuestion{Text: text, Multi: &several, Options: []protocol.MuxAskOption{{Label: "one"}, {Label: "two"}}})
	}
	ask.Text = ask.Questions[0].Text
	return &ask
}

func TestTypedRow(t *testing.T) {
	const folder, drive = "Which folder?", "Which drive?"
	tabs, several := questionsOf(folder, drive), questionsOf("*"+folder)
	big := questionsOf("Which storage back end should the service use for the uploaded files, given that most of them are larger than a few hundred megabytes?",
		"*Which checks should run before a file is accepted?", "How long should a file be kept after its last download?")
	const text, lines, wide = "use the cache", "first\n\nthird", "use\tthe ❤️ 缓存 🙂 now"
	var words strings.Builder
	for i := 0; words.Len() < 700; i++ {
		fmt.Fprintf(&words, "word%03d ", i)
	}
	long := words.String()[:699] + "."

	run := func(tape *rowTape, text string, submit bool) (dispatchLook, error) {
		// A question that only stays open is looked at until the time is over.
		ctx, stop := context.WithTimeout(context.Background(), 300*time.Millisecond)
		defer stop()
		return quick().run(ctx, tape, protocol.AgentDispatch{Action: "keys", Text: text, Submit: submit})
	}

	for _, c := range []struct {
		screens, text string
		ask           *protocol.MuxAsk
	}{
		{"tabs-first-58", text, tabs},
		{"tabs-first-100", text, tabs},
		{"tabs-last-58", text, tabs},
		{"tabs-last-alone-100", text, tabs}, // the last of two, the first has no answer yet
		{"tabs-last-long-58", long, tabs},   // the page of answers has room for nothing but its end
		{"big-last-long-58", long, big},
		{"tabs-ticked-58", text, tabs},       // another answer for a question that had one
		{"tabs-both-ticked-100", text, tabs}, // the same with every question answered
		{"tabs-long-58", long, tabs},         // the row's beginning out of sight
		{"tabs-lines-100", lines, tabs},
		{"tabs-wide-58", wide, tabs},
		{"tabs-option-100", text, tabs}, // typed with the cursor on an option: the CLI takes it to its row
		{"several-58", text, several},
		{"several-100", text, several},
		{"several-long-58", long, several},
		{"several-lines-100", lines, several},
		{"several-ticked-58", text, several},
		{"mixed-first-100", text, questionsOf("*"+folder, drive)},
		{"mixed-last-58", text, questionsOf(folder, "*"+drive)},
		{"big-first-58", text, big},
		{"big-first-long-58", long, big},
		{"big-second-100", text, big},
	} {
		t.Run("[TC-PDAUTO-622] a text that went into its row is a success while the question stays open: "+c.screens, func(t *testing.T) {
			tape := tapeOf(t, c.screens, c.ask)
			seen, err := run(tape, c.text, true)
			codeIs(t, err, "ok")
			if !slices.Equal(tape.writes, []string{c.text, "\r"}) {
				t.Errorf("wrote %q", tape.writes)
			}
			if seen.state() != activity.StateWaiting || seen.activity.Ask == nil || deref(seen.activity.Ask.ID) != "occ-1" {
				t.Errorf("the caller cannot see that the question still waits: %+v", seen.activity)
			}
		})
	}

	t.Run("[TC-PDAUTO-622] without a hook that names the questions, the tab's new tick says it", func(t *testing.T) {
		for _, name := range []string{"tabs-first-58", "tabs-last-58", "several-58"} {
			_, err := run(tapeOf(t, name, nil), text, true)
			codeIs(t, err, "ok")
		}
	})

	// The same with the keys that keep Enter from breaking the line (enterRow).
	behind := func() *rowTape {
		tape := tapeOf(t, "tabs-broken-58", tabs)
		tape.entered = rowScreens(t, "tabs-first-58")[2]
		return tape
	}
	t.Run("[TC-PDAUTO-622] a text that ends in a backslash is looked at again behind the Left keys", func(t *testing.T) {
		tape := behind()
		_, err := run(tape, `D:\dir\`, true)
		codeIs(t, err, "ok")
		if !slices.Equal(tape.writes, []string{`D:\dir\`, "key:left", "\r"}) {
			t.Errorf("wrote %q", tape.writes)
		}
		tape, moved := behind(), rowScreens(t, "tabs-moved-58")[1]
		tape.leftTo = &moved
		_, err = run(tape, `D:\dir\`, true)
		codeIs(t, err, "KEYS_NO_EFFECT")
	})

	for _, c := range []struct {
		name, screens, text string
		ask                 *protocol.MuxAsk
		change              func(*rowTape)
	}{
		{"a person moved to another row before Enter, which picked that one", "tabs-moved-58", text, tabs, nil},
		{"a person moved to another row of several before Enter", "several-moved-58", text, several, nil},
		{"Enter broke the line in a tab", "tabs-broken-58", `D:\dir\`, tabs, nil},
		{"Enter broke the line in one of several answers", "several-broken-58", `D:\dir\`, several, nil},
		{"the row has other words", "tabs-first-58", "use the cash", tabs, nil},
		{"the chosen row has other words", "several-58", "use the cash", several, nil},
		{"the tab had words already, and the text went behind them", "tabs-worded-58", text, tabs, nil},
		{"the text never showed, and another question is in front", "tabs-first-58", text, tabs, func(r *rowTape) { r.typed = r.asked }},
		{"the text never showed in one of several answers", "several-58", text, several, func(r *rowTape) { r.typed = r.asked }},
		{"Enter was not taken in a tab", "tabs-first-58", text, tabs, func(r *rowTape) { r.entered = r.typed }},
		{"Enter was not taken in one of several answers", "several-58", text, several, func(r *rowTape) { r.entered = r.typed }},
		{"Enter was not taken in one of several answers among other questions", "mixed-first-100", text, questionsOf("*"+folder, drive), func(r *rowTape) { r.entered = r.typed }},
		{"another question is in front and the one answered has no tick", "tabs-first-58", text, tabs, func(r *rowTape) {
			r.entered.Lines = reworded(r.entered.Lines, " "+rowTick, "")
		}},
		{"the question before is in front, not the next", "tabs-last-58", text, tabs, func(r *rowTape) { r.entered = rowScreens(t, "tabs-ticked-58")[0] }},
		{"the page lists another answer, which a key right before Enter picked", "tabs-last-58", text, tabs, func(r *rowTape) { r.entered.Lines = reworded(r.entered.Lines, text, "blue") }},
		{"the same without a hook that names the questions", "tabs-last-58", text, nil, func(r *rowTape) { r.entered.Lines = reworded(r.entered.Lines, text, "blue") }},
		{"a blank screen", "tabs-first-58", text, tabs, func(r *rowTape) { r.entered.Lines = make([]string, 15) }},
		{"a blank screen before Enter", "tabs-first-58", text, tabs, func(r *rowTape) { r.typed.Lines = make([]string, 15) }},
		{"the tab had words already, out of sight behind a long text", "tabs-worded-58", long, tabs, func(r *rowTape) { r.typed = rowScreens(t, "tabs-long-58")[1] }},
		{"every question had its answer, and the one before is in front", "tabs-last-58", text, tabs, func(r *rowTape) {
			r.asked, r.entered = rowScreens(t, "tabs-both-ticked-100")[2], rowScreens(t, "tabs-ticked-58")[0]
			for i, line := range r.entered.Lines {
				r.entered.Lines[i] = strings.Replace(line, "Drive ", "Drive "+rowTick, 1)
			}
		}},
		{"no hook named the questions, and no tab has a new tick", "tabs-ticked-58", text, nil, nil},
	} {
		t.Run("[TC-PDAUTO-622] no success when the screen does not show that the text went in: "+c.name, func(t *testing.T) {
			tape := tapeOf(t, c.screens, c.ask)
			if c.change != nil {
				c.change(tape)
			}
			seen, err := run(tape, c.text, true)
			codeIs(t, err, "KEYS_NO_EFFECT")
			if len(tape.writes) == 0 || tape.writes[len(tape.writes)-1] != "\r" {
				t.Errorf("wrote %q and no Enter: %+v", tape.writes, seen.activity)
			}
		})
	}

	t.Run("[TC-PDAUTO-622] a text that is not submitted is no answer yet", func(t *testing.T) {
		for _, name := range []string{"tabs-first-58", "several-58"} {
			tape := tapeOf(t, name, tabs)
			_, err := run(tape, text, false)
			codeIs(t, err, "KEYS_NO_EFFECT")
			if !slices.Equal(tape.writes, []string{text}) {
				t.Errorf("wrote %q", tape.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-622] the row of tabs is read where a narrow window wraps it", func(t *testing.T) {
		lines := recordedScreen(t, "cl353-ask-questions-30", "")
		head := headOf(lines)
		if want := []dialogTab{{name: "Checks"}, {name: "Branch"}}; !slices.Equal(head.tabs, want) || head.front != "Whichchecksshouldrun?" {
			t.Fatalf("read %+v", head)
		}
		for i, line := range lines {
			lines[i] = strings.Replace(line, "  Ask  Checks   Branch", "  Ask  Checks   Branch ✔", 1)
		}
		if head := headOf(lines); len(head.tabs) != 2 || head.tabs[0].ticked || !head.tabs[1].ticked {
			t.Fatalf("read %+v", head)
		}
	})
}

// reworded is a screen with words in place of others.
func reworded(lines []string, old, words string) []string {
	lines = slices.Clone(lines)
	for i, line := range lines {
		lines[i] = strings.ReplaceAll(line, old, words)
	}
	return lines
}
