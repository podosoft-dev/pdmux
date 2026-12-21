package agent

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// rowCLI is an AI CLI that asks something whose last row takes a text, as Claude Code 2.1.353
// has it (2026-12-20, 100x30 and 58x15): Enter right behind a backslash takes the backslash out,
// breaks the line and leaves the question open, and any other Enter submits the whole row,
// wherever the cursor is in it, a question's with the spaces at its end.
type rowCLI struct {
	profile string
	// escapes says that Enter behind a backslash breaks the line.
	escapes bool
	ask     *protocol.MuxAsk
	// lines is the recorded screen with the cursor on the first row.
	lines []string
	// pressErr refuses the keys other than Enter, as an older session engine does.
	pressErr error

	open         bool
	before, past string // the row's text on the two sides of the cursor
	writes       []string
	submitted    []string
}

func (c *rowCLI) look(context.Context) (dispatchLook, error) {
	if len(c.submitted) > 0 {
		return at("busy", c.profile), nil
	}
	look := at("waiting", c.profile)
	look.paste = true
	look.activity.Ask = c.ask
	look.screen.Lines = slices.Clone(c.lines)
	for i, line := range c.lines {
		if c.open && strings.Contains(line, "❯ 1. ") {
			look.screen.Lines[i] = strings.Replace(line, "❯", " ", 1)
		}
		if at := strings.Index(line, "  3. "); c.open && at >= 0 {
			// The row says what it is for until there is a text in it.
			if look.screen.Lines[i] = line[:at] + "❯" + line[at+1:]; c.before+c.past != "" {
				look.screen.Lines[i] = line[:at] + "❯ 3. " + c.before + c.past
			}
		}
	}
	return look, nil
}

func (c *rowCLI) write(_ context.Context, _ dispatchLook, text string, paste, _ bool) error {
	c.writes = append(c.writes, text)
	switch {
	case paste:
		c.before += text
	case c.escapes && strings.HasSuffix(c.before, `\`):
		c.before = strings.TrimSuffix(c.before, `\`) + "\n"
	default:
		c.submitted = append(c.submitted, c.before+c.past)
	}
	return nil
}

func (c *rowCLI) press(_ context.Context, _ dispatchLook, key string) error {
	if c.pressErr != nil {
		return c.pressErr
	}
	c.writes = append(c.writes, "key:"+key)
	switch {
	case key == "down" || key == "3":
		c.open = true
	case key == "space":
		c.before += " "
	case key == "left" && c.before != "":
		last := len(c.before) - 1
		c.before, c.past = c.before[:last], c.before[last:]+c.past
	}
	return nil
}

func (c *rowCLI) clear(context.Context) (dispatchLook, error) {
	return dispatchLook{}, refuse("NOT_SHELL", "not a shell")
}

func TestAnswerBackslash(t *testing.T) {
	question := ask353(activity.AskQuestion, "", "Which name should the new function use: sum_all or total?")
	plan := ask353(activity.AskPlan, "", "")
	id := "occ-1"
	question.ID, plan.ID = &id, &id
	keys := protocol.AgentDispatch{Action: "keys", Keys: []string{"down", "down"}, Submit: true}
	own := answerOf("own", nil)
	revise := answerOf("revise", nil)
	run := func(cli *rowCLI, command protocol.AgentDispatch, text string) error {
		command.Text = text
		// A question that stays open is looked at until the time is over.
		ctx, stop := context.WithTimeout(context.Background(), 2*time.Second)
		defer stop()
		_, err := quick().run(ctx, cli, command)
		return err
	}
	asking := func(screen string, ask *protocol.MuxAsk) *rowCLI {
		return &rowCLI{profile: "claude", escapes: true, ask: ask, lines: recordedScreen(t, "cl353-"+screen, "")}
	}
	rows := []struct {
		name, screen string
		ask          *protocol.MuxAsk
		command      protocol.AgentDispatch
		pressed      []string
	}{
		{"a question, by keys", "ask-question", question, keys, []string{"key:down", "key:down"}},
		{"a question, by its answer", "ask-question", question, own, []string{"key:3"}},
		{"a question at 50 columns, by its answer", "ask-question-50", question, own, []string{"key:3"}},
		{"a plan, by keys", "ask-plan", plan, keys, []string{"key:down", "key:down"}},
		{"a plan, by its answer", "ask-plan", plan, revise, []string{"key:3"}},
	}

	for _, row := range rows {
		t.Run("[TC-PDAUTO-618] a text that ends in a backslash is submitted once as it was given: "+row.name, func(t *testing.T) {
			for text, lefts := range map[string]int{`D:\`: 1, `D:\\`: 2, `D:\\\`: 3, `\`: 1, `C:\dir\`: 1, `in 🙂\`: 1} {
				cli := asking(row.screen, row.ask)
				codeIs(t, run(cli, row.command, text), "ok")
				if !slices.Equal(cli.submitted, []string{text}) {
					t.Errorf("submitted %q, want %q", cli.submitted, text)
				}
				want := append(append(slices.Clone(row.pressed), text), slices.Repeat([]string{"key:left"}, lefts)...)
				if want = append(want, "\r"); !slices.Equal(cli.writes, want) {
					t.Errorf("wrote %q, want %q", cli.writes, want)
				}
			}
		})

		t.Run("[TC-PDAUTO-618] any other text gets its Enter and no other key: "+row.name, func(t *testing.T) {
			for _, text := range []string{`D:\dir`, "use total"} {
				cli := asking(row.screen, row.ask)
				codeIs(t, run(cli, row.command, text), "ok")
				if want := append(slices.Clone(row.pressed), text, "\r"); !slices.Equal(cli.writes, want) || !slices.Equal(cli.submitted, []string{text}) {
					t.Errorf("wrote %q, want %q; submitted %q", cli.writes, want, cli.submitted)
				}
			}
		})
	}

	t.Run("[TC-PDAUTO-618] on the last of two lines, and with a space or a line break behind it", func(t *testing.T) {
		for text, behind := range map[string][]string{"first\nD:\\": {"key:left", "\r"}, "D:\\\nsecond": {"\r"}, `D:\ `: {"\r"}, "D:\\\n": {"\r"}} {
			cli := asking("ask-question", question)
			codeIs(t, run(cli, keys, text), "ok")
			if want := append([]string{"key:down", "key:down", text}, behind...); !slices.Equal(cli.writes, want) || !slices.Equal(cli.submitted, []string{text}) {
				t.Errorf("wrote %q, want %q; submitted %q", cli.writes, want, cli.submitted)
			}
		}
	})

	t.Run("[TC-PDAUTO-618] no key for a text that is left in the row, nor for a CLI whose Enter submits it", func(t *testing.T) {
		left := keys
		left.Submit = false
		cli := asking("ask-question", question)
		short, stop := context.WithTimeout(context.Background(), 300*time.Millisecond)
		defer stop()
		left.Text = `D:\`
		_, err := quick().run(short, cli, left)
		codeIs(t, err, "KEYS_NO_EFFECT")
		if want := []string{"key:down", "key:down", `D:\`}; !slices.Equal(cli.writes, want) || cli.before != `D:\` {
			t.Errorf("wrote %q, want %q; the row has %q", cli.writes, want, cli.before)
		}
		codex := asking("ask-question", question)
		codex.profile, codex.escapes = "codex", false
		codeIs(t, run(codex, keys, `D:\`), "ok")
		if want := []string{"key:down", "key:down", `D:\`, "\r"}; !slices.Equal(codex.writes, want) {
			t.Errorf("wrote %q, want %q", codex.writes, want)
		}
	})

	t.Run("[TC-PDAUTO-618] where the session's engine cannot press Left, Enter is not pressed and the text stays whole", func(t *testing.T) {
		cli := asking("ask-question", question)
		cli.open, cli.pressErr = true, refuse("SESSION_ENGINE_UPDATE_REQUIRED", "an older engine")
		typed := keys
		typed.Keys = nil
		codeIs(t, run(cli, typed, `D:\`), "SUBMIT_UNCONFIRMED")
		if cli.before != `D:\` || !slices.Equal(cli.writes, []string{`D:\`}) {
			t.Errorf("the row has %q after %q", cli.before, cli.writes)
		}
	})
}
