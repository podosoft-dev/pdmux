package activity

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

// TestOnlyHint reads the box's rows as the CLIs drew them, recorded with their
// attributes on 2026-12-19 (Claude Code 2.1.353, Codex 0.179.0).
func TestOnlyHint(t *testing.T) {
	claude, codex := profileNamed(t, "claude"), profileNamed(t, "codex")
	rule := strings.Repeat("─", 30)
	grey, mark, sharp := "\x1b[38;2;136;136;136m"+rule, "\x1b[39m❯\u00a0", "\x1b[1m\x1b[39m›\x1b[0m "
	// read is OnlyHint on the rows as drawn, with the cursor at the box's start.
	read := func(profile Profile, above, box string) (hint, told bool) {
		drawn := []string{above, box, above}
		screen := Screen{CursorX: 2, CursorY: 1}
		for _, row := range drawn {
			screen.Lines = append(screen.Lines, strings.TrimRight(ansi.Strip(row), " "))
		}
		if !BoxText(profile, screen) {
			t.Fatalf("%q: no text after the mark", box)
		}
		return OnlyHint(profile, screen, drawn)
	}

	t.Run("[TC-PDAUTO-469] the CLI's own hint is told by its style: faint, the grey of a light theme, or a custom theme's colour", func(t *testing.T) {
		for name, c := range map[string]struct {
			profile Profile
			box     string
		}{
			"a first prompt":     {claude, mark + "\x1b[7mT\x1b[0;2mry\x1b[0m \x1b[2m\"write\x1b[0m \x1b[2ma\x1b[0m \x1b[2mtest\x1b[0m \x1b[2mfor\x1b[0m \x1b[2m<filepath>\"\x1b[0m"},
			"a suggested prompt": {claude, mark + "\x1b[7mr\x1b[0;2mun the tests again\x1b[0m"},
			"after a failure":    {claude, mark + "\x1b[7mS\x1b[0;2mend a message to try again\x1b[0m"},
			"a light theme":      {claude, mark + "\x1b[7mT\x1b[0m\x1b[38;2;95;95;95mry\x1b[39m \x1b[38;2;95;95;95m\"fix\x1b[39m \x1b[38;2;95;95;95merrors\"\x1b[39m"},
			"light, 256 colours": {claude, mark + "\x1b[7mT\x1b[0m\x1b[38;5;240mry\x1b[39m \x1b[38;5;240m\"how\x1b[39m \x1b[38;5;240mdo\x1b[39m"},
			"light, ANSI":        {claude, mark + "\x1b[7mT\x1b[0m\x1b[90mry\x1b[39m \x1b[90m\"edit\x1b[39m \x1b[90mto…\""},
			"a custom theme":     {claude, mark + "\x1b[7mT\x1b[0m\x1b[38;2;122;111;155mry\x1b[39m \x1b[38;2;122;111;155m\"fix\x1b[39m"},
			"Codex":              {codex, sharp + "\x1b[2mAsk Codex to do anything\x1b[0m"},
		} {
			if hint, told := read(c.profile, grey, c.box); !hint || !told {
				t.Errorf("%s: hint %v told %v, want the hint", name, hint, told)
			}
		}
	})

	t.Run("[TC-PDAUTO-469] a person's text with the cursor at its start is drawn otherwise, down to one letter", func(t *testing.T) {
		for name, c := range map[string]struct {
			profile Profile
			box     string
		}{
			"text":             {claude, mark + "\x1b[7mh\x1b[0mello world"},
			"one letter":       {claude, mark + "\x1b[7mx\x1b[0m"},
			"one wide letter":  {claude, mark + "\x1b[7m漢\x1b[0m"},
			"a command":        {claude, mark + "\x1b[7m/\x1b[0mmodel opus"},
			"a folded paste":   {claude, mark + "\x1b[7m[\x1b[0mPasted text #1 +40 lines]"},
			"a lit word":       {claude, mark + "\x1b[7mu\x1b[0m\x1b[38;2;178;76;25ml\x1b[38;2;127;76;0mt\x1b[38;2;25;127;50mr\x1b[39m"},
			"the hint's words": {claude, mark + "\x1b[7mT\x1b[0mry \"fix errors\""},
			"Codex":            {codex, sharp + "hello world"},
			"Codex, /unknown":  {codex, sharp + "/zzz"},
			"Codex, a letter":  {codex, sharp + "x"},
		} {
			if hint, told := read(c.profile, grey, c.box); hint || !told {
				t.Errorf("%s: hint %v told %v, want a person's text", name, hint, told)
			}
		}
	})

	t.Run("[TC-PDAUTO-469] where the CLI draws no colour at all the two look the same, which is said", func(t *testing.T) {
		for _, box := range []string{mark + "\x1b[7mT\x1b[0mry \"fix errors\"", mark + "\x1b[7mh\x1b[0mello"} {
			if hint, told := read(claude, rule, box); hint || told {
				t.Errorf("%q: hint %v told %v, want neither", box, hint, told)
			}
		}
		// Codex with NO_COLOR still draws its hint faint, and then a text is told.
		if hint, told := read(codex, "", "\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m"); !hint || !told {
			t.Errorf("a faint hint under no frame: hint %v told %v", hint, told)
		}
	})

	t.Run("[TC-PDAUTO-469] rows that are not the box that was looked at are no hint", func(t *testing.T) {
		faint := mark + "\x1b[7mT\x1b[0;2mry\x1b[0m"
		screen := Screen{Lines: []string{rule, "❯\u00a0Try", rule}, CursorX: 2, CursorY: 1}
		if hint, _ := OnlyHint(claude, screen, []string{grey, faint, grey}); !hint {
			t.Fatal("the box as it was is no hint: the cases below say nothing")
		}
		for name, drawn := range map[string][]string{
			"nothing read": nil, "the row is missing": {grey}, "another text": {grey, mark + "\x1b[7mr\x1b[0;2mun it\x1b[0m", grey}, "moved down": {"", grey, faint},
		} {
			if hint, told := OnlyHint(claude, screen, drawn); hint || !told {
				t.Errorf("%s: hint %v told %v, want neither a hint nor a pass", name, hint, told)
			}
		}
		// At the top of the screen there is no row above.
		top := Screen{Lines: []string{"❯\u00a0Try", rule}, CursorX: 2, CursorY: 0}
		if hint, _ := OnlyHint(claude, top, []string{faint, grey}); !hint {
			t.Error("the hint on the screen's first row is not told")
		}
	})
}
