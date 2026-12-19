package agent

import (
	"slices"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// recorded353 is a dialog recorded from Claude Code 2.1.353 (2026-12-19) and the
// ask its hook reports for it, in the folder folder353.
const folder353 = "/home/user/work/folders-of-many-checkouts-of-one-team/m/live"

func ask353(kind, tool, text string) *protocol.MuxAsk {
	ask := protocol.NewMuxAsk()
	ask.Kind, ask.Text = kind, text
	if tool != "" {
		ask.Tool = &tool
	}
	if kind == activity.AskQuestion {
		ask.Questions = []protocol.MuxAskQuestion{{Text: text, Options: []protocol.MuxAskOption{{Label: "sum_all"}, {Label: "total"}}}}
	}
	return &ask
}

func TestAnswerDialogs353(t *testing.T) {
	answers := quick().answersOf("claude")
	screen := func(t *testing.T, name string) []string { return recordedScreen(t, "cl353-"+name, "") }
	read := func(t *testing.T, name string) ([]string, dialogRows) {
		t.Helper()
		lines := screen(t, name)
		rows, ok := readRows(lines, answers.Cursor)
		if !ok {
			t.Fatalf("%s: its rows were not read", name)
		}
		return lines, rows
	}
	const question = "Which name should the new function use: sum_all or total?"
	kind := func(word string) *string { return &word }

	t.Run("[TC-PDAUTO-456] the questions of Claude Code 2.1.353 are the ask they show, and their rows are found by their words", func(t *testing.T) {
		for _, c := range []struct {
			screen string
			ask    *protocol.MuxAsk
			answer protocol.DispatchAnswer
			key    string
		}{
			{"ask-bash", ask353("permission", "Bash", "sleep 5 && touch a.txt"), protocol.DispatchAnswer{Act: "allow"}, "1"},
			{"ask-bash-50", ask353("permission", "Bash", "sleep 5 && touch a.txt"), protocol.DispatchAnswer{Act: "allow"}, "1"},
			{"ask-write", ask353("permission", "Write", folder353+"/b.txt"), protocol.DispatchAnswer{Act: "allow"}, "1"},
			{"ask-edit", ask353("permission", "Edit", folder353+"/b.txt"), protocol.DispatchAnswer{Act: "allow"}, "1"},
			{"ask-edit-30", ask353("permission", "Edit", folder353+"/b.txt"), protocol.DispatchAnswer{Act: "refuse"}, "escape"},
			{"ask-fetch", ask353("permission", "WebFetch", `{"url":"https://example.com","prompt":"title"}`), protocol.DispatchAnswer{Act: "allow"}, "1"},
			{"ask-mcp", ask353("permission", "mcp__lab__add_numbers", `{"a":2,"b":3}`), protocol.DispatchAnswer{Act: "allow"}, "1"},
			{"ask-question", ask353("question", "", question), protocol.DispatchAnswer{Act: "choose", Label: kind("total")}, "2"},
			{"ask-question-50", ask353("question", "", question), protocol.DispatchAnswer{Act: "own"}, "3"},
			{"ask-plan", ask353("plan", "", ""), protocol.DispatchAnswer{Act: "approve", Approve: kind("manual")}, "2"},
			{"ask-plan", ask353("plan", "", ""), protocol.DispatchAnswer{Act: "approve", Approve: kind("auto")}, "1"},
			{"ask-plan", ask353("plan", "", ""), protocol.DispatchAnswer{Act: "revise"}, "3"},
			{"ask-plan-50", ask353("plan", "", ""), protocol.DispatchAnswer{Act: "approve", Approve: kind("manual")}, "2"},
		} {
			lines, rows := read(t, c.screen)
			if err := dialogIsAsk(lines, rows, c.ask, folder353); err != nil {
				t.Errorf("%s: %v", c.screen, err)
			}
			if got, err := answerRow(c.answer, c.ask, rows, answers); err != nil || got.key != c.key {
				t.Errorf("%s %s: %+v %v, want key %s", c.screen, c.answer.Act, got, err, c.key)
			}
		}
	})

	t.Run("[TC-PDAUTO-456] another subject, or a plan shown in part or beside another dialog, is not the ask", func(t *testing.T) {
		for name, ask := range map[string]*protocol.MuxAsk{
			"ask-bash":     ask353("permission", "Bash", "sleep 5 && touch b.txt"),
			"ask-write":    ask353("permission", "Write", folder353+"/c.txt"),
			"ask-edit":     ask353("permission", "Write", folder353+"/b.txt"),
			"ask-fetch":    ask353("permission", "WebFetch", `{"url":"https://example.org","prompt":"title"}`),
			"ask-mcp":      ask353("permission", "mcp__lab__add_numbers", `{"a":2,"b":4}`),
			"ask-question": ask353("question", "", "Which name?"),
			"ask-plan-50":  ask353("permission", "Bash", "sleep 5 && touch a.txt"),
			// Two questions at once, and a question that is no plan.
			"ask-questions":   ask353("question", "", "Which checks should run?"),
			"ask-question-50": ask353("plan", "", ""),
		} {
			lines, rows := read(t, name)
			if dialogIsAsk(lines, rows, ask, folder353) == nil {
				t.Errorf("%s passed for another ask", name)
			}
		}
		plan := ask353("plan", "", "")
		lines := screen(t, "ask-plan")
		changed := func(from, to string) []string {
			out := slices.Clone(lines)
			at := slices.IndexFunc(out, func(line string) bool { return strings.Contains(line, from) })
			if at < 0 {
				t.Fatalf("no row with %q", from)
			}
			out[at] = strings.Replace(out[at], from, to, 1)
			return out
		}
		for why, shown := range map[string][]string{
			"another title":     changed("Ready to code?", "Create file"),
			"another question":  changed("Would you like to proceed?", "Do you want to proceed?"),
			"a counter":         changed("Ready to code?", "Ready to code?   1 of 2"),
			"its top not drawn": lines[slices.IndexFunc(lines, func(line string) bool { return strings.Contains(line, "Ready to code?") }):],
		} {
			rows, ok := readRows(shown, answers.Cursor)
			if !ok {
				t.Fatalf("%s: rows not read", why)
			}
			if dialogIsAsk(shown, rows, plan, folder353) == nil {
				t.Errorf("%s: taken as the plan", why)
			}
		}
		// A rule the plan's text draws is indented: it is not the dialog's.
		ruled := changed("Context", strings.Repeat("\u2500", 40))
		rows, _ := readRows(ruled, answers.Cursor)
		if err := dialogIsAsk(ruled, rows, plan, folder353); err != nil {
			t.Errorf("a plan with a rule in its text: %v", err)
		}
	})
}
