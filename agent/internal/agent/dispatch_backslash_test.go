package agent

import (
	"context"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/charmbracelet/x/ansi"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// backslashCLI is an AI CLI with a text box as Claude Code 2.1.353 has it (2026-12-20, 100x30
// and 58x15): Enter right behind a backslash takes the backslash out and breaks the line, any
// other Enter submits the text without the spaces and line breaks at its end, and a paste above
// 800 characters is one mark in the box, whose text is submitted untouched.
type backslashCLI struct {
	profile string
	// escapes says that Enter behind a backslash breaks the line.
	escapes bool
	// drops is how many Enters do not arrive; typed is what a person types after the first.
	drops int
	typed string
	// pressErr refuses the keys other than Enter, as an older session engine does.
	pressErr error

	box, folded string
	writes      []string
	submitted   []string
}

const foldMark = "[Pasted text #1]"

func (c *backslashCLI) look(context.Context) (dispatchLook, error) {
	if c.box == "" {
		if len(c.submitted) > 0 {
			return at("busy", c.profile), nil
		}
		return at("idle", c.profile), nil
	}
	mark := at("idle", c.profile).screen.Lines[2]
	rule := strings.Repeat("─", 40)
	lines := []string{"", rule}
	var row string
	for i, line := range strings.Split(c.box, "\n") {
		if row = "  " + line; i == 0 {
			row = mark + line
		}
		lines = append(lines, strings.TrimRight(row, " "))
	}
	look := at("draft", c.profile)
	look.screen = activity.Screen{Lines: append(lines, rule, "  ? for shortcuts"), CursorX: ansi.StringWidth(row), CursorY: len(lines) - 1}
	return look, nil
}

func (c *backslashCLI) write(_ context.Context, _ dispatchLook, text string, paste, _ bool) error {
	c.writes = append(c.writes, text)
	switch {
	case paste && utf8.RuneCountInString(text) > 800:
		c.folded = text
		c.box += foldMark
	case paste:
		c.box += text
	case c.drops > 0:
		c.drops--
		c.box += c.typed
	case c.escapes && strings.HasSuffix(c.box, `\`):
		c.box = strings.TrimSuffix(c.box, `\`) + "\n"
	default:
		c.submitted = append(c.submitted, strings.Replace(strings.TrimRight(c.box, " \n"), foldMark, c.folded, 1))
		c.box = ""
	}
	return nil
}

func (c *backslashCLI) press(_ context.Context, _ dispatchLook, key string) error {
	if c.pressErr != nil {
		return c.pressErr
	}
	c.writes = append(c.writes, "key:"+key)
	if key == "space" {
		c.box += " "
	}
	return nil
}

func (c *backslashCLI) clear(context.Context) (dispatchLook, error) {
	return dispatchLook{}, refuse("NOT_SHELL", "not a shell")
}

func TestDispatchBackslash(t *testing.T) {
	send := func(cli *backslashCLI, text string, submit bool) error {
		_, err := quick().send(context.Background(), cli, text, submit)
		return err
	}
	claude := func() *backslashCLI { return &backslashCLI{profile: "claude", escapes: true} }
	long := strings.Repeat("word ", 250) + `C:\`

	for _, c := range []struct{ name, text string }{
		{"one backslash", `look in C:\`},
		{"two", `look in C:\\`},
		{"three", `look in C:\\\`},
		{"nothing but a backslash", `\`},
		{"on the last of three lines", "first\nsecond\nlook in C:\\"},
		{"on both lines", "look in C:\\\nand D:\\"},
		{"after a wide character", `look in 🙂\`},
		{"a text the CLI folds", long},
	} {
		t.Run("[TC-PDAUTO-601] a prompt that ends in a backslash is submitted once as it was given: "+c.name, func(t *testing.T) {
			cli := claude()
			codeIs(t, send(cli, c.text, true), "ok")
			if !slices.Equal(cli.submitted, []string{c.text}) {
				t.Errorf("submitted %q, want %q", cli.submitted, c.text)
			}
			if want := []string{c.text, "key:space", "\r"}; !slices.Equal(cli.writes, want) {
				t.Errorf("wrote %q, want %q", cli.writes, want)
			}
		})
	}

	t.Run("[TC-PDAUTO-601] an Enter that never arrived is pressed again, and the prompt is submitted once", func(t *testing.T) {
		cli := claude()
		cli.drops = 1
		codeIs(t, send(cli, `look in C:\`, true), "ok")
		if !slices.Equal(cli.submitted, []string{`look in C:\`}) || !slices.Equal(cli.writes, []string{`look in C:\`, "key:space", "\r", "\r"}) {
			t.Errorf("submitted %q after %q", cli.submitted, cli.writes)
		}
	})

	// Recorded with rows filled to their ends: the space begins a row of its own.
	t.Run("[TC-PDAUTO-601] the same with the beginning of the text out of sight and the cursor on a row of its own", func(t *testing.T) {
		text := strings.Repeat("abcdefghij", 43) + `a\`
		box, spaced, taken := recorded(t, "claude", "cl353-draft-backslash"), recorded(t, "claude", "cl353-draft-backslash-space"), recorded(t, "claude", "cl353-draft-above-taken")
		target := &longTextCLI{scripted: scripted{looks: []dispatchLook{recorded(t, "claude", "cl353-idle-50")}}, box: box, enters: []dispatchLook{spaced, spaced, taken}}
		_, err := quick().send(context.Background(), target, text, true)
		codeIs(t, err, "ok")
		if !slices.Equal(target.writes, []string{text, "key:space", "\r", "\r"}) {
			t.Errorf("wrote %q", target.writes)
		}
	})

	t.Run("[TC-PDAUTO-601] what a person typed after it is not submitted", func(t *testing.T) {
		cli := claude()
		cli.drops, cli.typed = 1, "rm the"
		codeIs(t, send(cli, `look in C:\`, true), "SUBMIT_UNCONFIRMED")
		if len(cli.submitted) != 0 || cli.box != `look in C:\ rm the` || !slices.Equal(cli.writes, []string{`look in C:\`, "key:space", "\r"}) {
			t.Errorf("submitted %q, the box has %q after %q", cli.submitted, cli.box, cli.writes)
		}
	})

	t.Run("[TC-PDAUTO-601] only a prompt that needs it gets the space", func(t *testing.T) {
		codex := func() *backslashCLI { return &backslashCLI{profile: "codex"} }
		for _, c := range []struct {
			name, text string
			cli        *backslashCLI
			submit     bool
			space      bool
		}{
			{"a backslash at the end", `C:\`, claude(), true, true},
			{"left in the box for a person", `C:\`, claude(), false, false},
			{"a backslash in the middle", `C:\dir`, claude(), true, false},
			{"at the end of the first line", "C:\\\nand this", claude(), true, false},
			{"a space after it", `C:\ `, claude(), true, false},
			{"a line break after it", "C:\\\n", claude(), true, false},
			{"a CLI whose Enter submits it", `C:\`, codex(), true, false},
		} {
			codeIs(t, send(c.cli, c.text, c.submit), "ok")
			want := []string{c.text}
			if c.space {
				want = append(want, "key:space")
			}
			if c.submit {
				want = append(want, "\r")
			}
			if !slices.Equal(c.cli.writes, want) {
				t.Errorf("%s: wrote %q, want %q", c.name, c.cli.writes, want)
			}
			if got := strings.TrimRight(c.text, " \n"); c.submit && !slices.Equal(c.cli.submitted, []string{got}) {
				t.Errorf("%s: submitted %q, want %q", c.name, c.cli.submitted, got)
			}
		}
	})

	t.Run("[TC-PDAUTO-601] where the session's engine cannot press the space, Enter is not pressed and the text stays whole", func(t *testing.T) {
		cli := claude()
		cli.pressErr = refuse("SESSION_ENGINE_UPDATE_REQUIRED", "an older engine")
		codeIs(t, send(cli, `look in C:\`, true), "SUBMIT_UNCONFIRMED")
		if cli.box != `look in C:\` || !slices.Equal(cli.writes, []string{`look in C:\`}) {
			t.Errorf("the box has %q after %q", cli.box, cli.writes)
		}
	})
}
