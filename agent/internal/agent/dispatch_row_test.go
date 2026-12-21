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

// rowTape is Claude Code 2.1.353 with a question: what it showed with the cursor on a row,
// with the text typed there, and after Enter. The three were recorded one after the other
// (testdata/rows, 2026-12-20).
type rowTape struct {
	ask                   *protocol.MuxAsk
	asked, typed, entered activity.Screen
	writes                []string
	pasted, submitted     bool
	// leftTo is what the screen shows from the Left key on, when that is another one.
	leftTo *activity.Screen
	// closes says that the dialog is over with Enter; first is what the screen shows for the next
	// after looks, before the CLI prints the answer.
	closes bool
	first  activity.Screen
	after  int
	// opened is the screen before the first key, when that is another one.
	opened *activity.Screen
	// person is called before every look at the text, with its number, and before Enter is
	// taken, with -1: somebody else at the same terminal.
	person func(look int)
	looks  int
	// key names the terminal, and behind is called before every look after Enter: the CLI's
	// hooks write meanwhile.
	key    string
	behind func()
}

// now is what the CLI shows, and whether it asks.
func (r *rowTape) now() (activity.Screen, bool) {
	switch {
	case r.submitted:
		return r.entered, !r.closes
	case r.pasted:
		return r.typed, true
	case r.opened != nil:
		return *r.opened, true
	}
	return r.asked, true
}

func (r *rowTape) look(context.Context) (dispatchLook, error) {
	if r.pasted && !r.submitted && r.person != nil {
		r.looks++
		r.person(r.looks)
	}
	if r.submitted && r.behind != nil {
		r.behind()
	}
	screen, asks := r.now()
	look := at(activity.StateWaiting, "claude")
	look.paste, look.activity.Ask, look.screen, look.key = true, r.ask, screen, r.key
	if !asks {
		look = at(activity.StateBusy, "claude")
		look.paste, look.screen, look.key = true, screen, r.key
		if r.after--; r.after >= 0 {
			look.screen = r.first
		}
	}
	return look, nil
}

func (r *rowTape) write(_ context.Context, seen dispatchLook, text string, paste, guardOutput bool) error {
	if !paste && r.person != nil {
		r.person(-1)
	}
	if now, _ := r.now(); !paste && guardOutput && !slices.Equal(now.Lines, seen.screen.Lines) {
		return refuse("SEND_OUTPUT_CHANGED", "the screen changed")
	}
	r.writes = append(r.writes, text)
	r.pasted, r.submitted = r.pasted || paste, r.submitted || !paste
	return nil
}

func (r *rowTape) press(_ context.Context, _ dispatchLook, key string) error {
	r.writes, r.opened = append(r.writes, "key:"+key), nil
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
	long := rowWords(700)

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

// A dialog that closes with its answer, whichever row Enter took.
func TestTypedAnswer(t *testing.T) {
	const text, lines, wide = "use the cache", "first\n\nthird", "use\tthe ❤️ 缓存 🙂 now"
	long := rowWords(700)
	folder := questionsOf("Which folder?")
	plan := protocol.NewMuxAsk()
	plan.Kind, plan.ID = activity.AskPlan, folder.ID
	none := func(*rowTape) {}
	tape := func(t *testing.T, screens string, ask *protocol.MuxAsk, change func(*rowTape)) *rowTape {
		tape := tapeOf(t, screens, ask)
		tape.closes = true
		change(tape)
		return tape
	}
	run := func(tape *rowTape, command protocol.AgentDispatch, text string) error {
		ctx, stop := context.WithTimeout(context.Background(), 300*time.Millisecond)
		defer stop()
		command.Text, command.Submit = text, true
		_, err := quick().run(ctx, tape, command)
		return err
	}
	keys := protocol.AgentDispatch{Action: "keys"}
	wrote := func(t *testing.T, tape *rowTape, want ...string) {
		t.Helper()
		if !slices.Equal(tape.writes, want) {
			t.Errorf("wrote %q, want %q", tape.writes, want)
		}
	}
	// goes is a person who moves to the row above the text (rowTape.person).
	goes := func(look int) func(*rowTape) {
		return func(r *rowTape) {
			moved := rowScreens(t, "one-moved-58")[1]
			r.person = func(now int) {
				if now == look {
					r.typed = moved
				}
			}
		}
	}
	another := func(r *rowTape) { r.entered = rowScreens(t, "one-moved-58")[2] }
	earlier := func(answers ...string) func(*rowTape) {
		return func(r *rowTape) {
			for i, answer := range answers {
				answers[i] = "  ⎿ \u00a0· Which folder? → " + answer
			}
			r.asked.Lines = append(slices.Clone(answers), r.asked.Lines...)
			r.asked.CursorY += len(answers)
			r.entered.Lines = append(slices.Clone(answers), r.entered.Lines...)
		}
	}

	for _, c := range []struct {
		name, screens, text string
		ask                 *protocol.MuxAsk
		change              func(*rowTape)
	}{
		{"58 columns", "one-58", text, folder, none},
		{"100 columns", "one-100", text, folder, none},
		{"no hook named the question", "one-58", text, nil, none},
		{"typed over an option", "one-option-58", text, folder, none},
		{"longer than the window", "one-long-58", long, folder, none},
		{"longer than the window, and no hook", "one-long-58", long, nil, none},
		{"three lines", "one-lines-100", lines, folder, none},
		{"wide letters and a tab", "one-wide-58", wide, folder, none},
		{"the CLI prints it a few looks later", "one-58", text, folder, func(r *rowTape) { r.after = 4 }},
		{"the host draws the text only after Enter", "one-58", text, folder, func(r *rowTape) { r.typed = r.asked }},
		{"the CLI prints nothing, and the text was in its row", "one-58", text, folder, func(r *rowTape) { r.after = 1 << 30 }},
		{"the same question had another answer before", "one-58", text, folder, earlier("two · note: use the cache")},
		{"the same question had the same answer before", "one-58", text, folder, earlier("two", text)},
		{"an earlier answer of the same question comes into sight first", "one-58", text, folder, func(r *rowTape) {
			r.after, r.first.Lines = 4, []string{"  ⎿ \u00a0· Which folder? → two", ""}
		}},
		{"a plan sent back with words", "plan-100", text, &plan, none},
		{"a plan sent back, and the words that say so out of sight", "plan-58", text, &plan, none},
		{"a plan sent back with the words of an earlier prompt", "plan-100", text, &plan, func(r *rowTape) {
			r.entered.Lines = append([]string{"❯ " + text, "", "● ok", ""}, r.entered.Lines...)
		}},
	} {
		t.Run("[TC-PDAUTO-639] a text that became the answer is a success: "+c.name, func(t *testing.T) {
			tape := tape(t, c.screens, c.ask, c.change)
			codeIs(t, run(tape, keys, c.text), "ok")
			wrote(t, tape, c.text, "\r")
		})
	}

	for _, c := range []struct {
		name   string
		change func(*rowTape)
	}{
		{"before the first look at the text", goes(1)},
		{"between the last look and Enter", goes(-1)},
		{"to the first row", func(r *rowTape) { r.typed = rowScreens(t, "one-first-58")[1] }},
		{"back to the option it was typed over", func(r *rowTape) {
			r.asked, r.typed = rowScreens(t, "one-option-58")[0], rowScreens(t, "one-first-58")[1]
		}},
		{"a person answered it", func(r *rowTape) { r.person = func(int) { r.submitted = true } }},
	} {
		t.Run("[TC-PDAUTO-639] no Enter for a person who took the question elsewhere: "+c.name, func(t *testing.T) {
			for _, ask := range []*protocol.MuxAsk{folder, nil} {
				tape := tape(t, "one-58", ask, c.change)
				codeIs(t, run(tape, keys, text), "KEYS_NO_EFFECT")
				wrote(t, tape, text)
			}
		})
	}

	t.Run("[TC-PDAUTO-639] no Enter for a person who went to another row after the key that leaves a backslash behind", func(t *testing.T) {
		const behind = text + `\`
		moved := rowScreens(t, "one-moved-58")[1]
		moved.Lines = reworded(moved.Lines, text, behind)
		tape := tape(t, "one-58", folder, func(r *rowTape) {
			r.typed.Lines, r.leftTo = reworded(r.typed.Lines, text, behind), &moved
		})
		codeIs(t, run(tape, keys, behind), "KEYS_NO_EFFECT")
		wrote(t, tape, behind, "key:left")
	})

	t.Run("[TC-PDAUTO-639] no Enter for a person who went to another row of a question that stays open, or of a plan", func(t *testing.T) {
		for screens, ask := range map[string]*protocol.MuxAsk{"tabs-moved-58": questionsOf("Which folder?", "Which drive?"), "several-moved-58": questionsOf("*Which folder?"), "plan-moved-58": &plan} {
			tape := tape(t, screens, ask, none)
			codeIs(t, run(tape, keys, text), "KEYS_NO_EFFECT")
			wrote(t, tape, text)
		}
	})

	for _, c := range []struct {
		name   string
		change func(*rowTape)
	}{
		{"the CLI names the other row, with the text as its note", another},
		{"it names it a few looks later", func(r *rowTape) { another(r); r.after = 4 }},
		{"it had the text as the answer of the same question before", func(r *rowTape) { another(r); earlier(text)(r) }},
		{"it shows only that earlier answer at first", func(r *rowTape) {
			another(r)
			earlier(text)(r)
			r.after, r.first.Lines = 4, r.asked.Lines[:1]
		}},
		{"it names the other row alone", func(r *rowTape) {
			another(r)
			r.entered.Lines = reworded(r.entered.Lines, " · note: "+text, "")
		}},
		{"the text never showed, and the CLI prints nothing", func(r *rowTape) { r.typed, r.after = r.asked, 1<<30 }},
		{"an earlier answer of the same question comes into sight first, which was the text", func(r *rowTape) {
			another(r)
			r.entered.Lines = append([]string{"  ⎿ \u00a0· Which folder? → " + text, ""}, r.entered.Lines...)
		}},
	} {
		t.Run("[TC-PDAUTO-639] no success when Enter took another row after all: "+c.name, func(t *testing.T) {
			tape := tape(t, "one-58", folder, c.change)
			codeIs(t, run(tape, keys, text), "KEYS_NO_EFFECT")
			wrote(t, tape, text, "\r")
		})
	}

	t.Run("[TC-PDAUTO-639] an answer is read whole over blank rows, and ends where the CLI goes on", func(t *testing.T) {
		const text = "one line\n\nanother 缓存 line that is longer than the window has room for, so that the CLI breaks it"
		asked, _ := tape(t, "one-58", folder, none).look(context.Background())
		row := quick().textRow(asked, text)
		for _, behind := range []string{"", "\n", "\n\n✻ Cooked for 0s\n     of another thing", "\n● Next\n"} {
			screen := strings.Split("● Answered Claude's questions:\n  ⎿ \u00a0· Which folder? → one line\n\n     another 缓存 line that is longer than\n     the window has room for, so that the\n     CLI breaks it"+behind, "\n")
			if ours, another := row.answer(screen); !ours || another {
				t.Errorf("read %q", answeredOf(screen))
			}
		}
	})

	t.Run("[TC-PDAUTO-639] without a hook the CLI's own words say it too", func(t *testing.T) {
		codeIs(t, run(tape(t, "one-58", nil, another), keys, text), "KEYS_NO_EFFECT")
	})

	t.Run("[TC-PDAUTO-639] no success for a plan that Enter approved after all, with the text as the next prompt", func(t *testing.T) {
		for _, size := range []string{"58", "100"} {
			tape := tape(t, "plan-"+size, &plan, func(r *rowTape) { r.entered = rowScreens(t, "plan-moved-"+size)[2] })
			codeIs(t, run(tape, keys, text), "KEYS_NO_EFFECT")
			wrote(t, tape, text, "\r")
		}
	})

	t.Run("[TC-PDAUTO-639] the answer of a judge says which of the two it was", func(t *testing.T) {
		opened := func(r *rowTape) { first := rowScreens(t, "one-option-58")[0]; r.opened = &first }
		for code, change := range map[string]func(*rowTape){"ok": none, "ANSWER_STILL_OPEN": goes(-1), "ASK_CHANGED": another} {
			tape := tape(t, "one-58", folder, func(r *rowTape) { opened(r); change(r) })
			codeIs(t, run(tape, answerOf("own", nil), text), code)
			want := []string{"key:3", text, "\r"}
			if code == "ANSWER_STILL_OPEN" {
				want = want[:2]
			}
			wrote(t, tape, want...)
		}
	})
}

// rowWords is a text of size bytes without two equal words.
func rowWords(size int) string {
	var words strings.Builder
	for i := 0; words.Len() < size; i++ {
		fmt.Fprintf(&words, "word%03d ", i)
	}
	return words.String()[:size-1] + "."
}

// reworded is a screen with words in place of others.
func reworded(lines []string, old, words string) []string {
	lines = slices.Clone(lines)
	for i, line := range lines {
		lines[i] = strings.ReplaceAll(line, old, words)
	}
	return lines
}
