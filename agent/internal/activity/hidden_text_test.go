package activity

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// hiddenTexts are the recorded screens whose input box has the first rows of the text in it
// out of sight, and where the text was read by hand.
func hiddenTexts(t *testing.T) map[string]Screen {
	t.Helper()
	screens := map[string]Screen{}
	for _, name := range []string{"cl353-draft-above-named", "cl353-draft-above-moved", "cl353-draft-above-moved-named"} {
		screens[name] = loadScreen(t, name)
	}
	for name := range longPrompts() {
		screens[name] = loadScreen(t, name)
	}
	return screens
}

func TestHiddenText(t *testing.T) {
	claude := profileNamed(t, "claude")

	t.Run("[TC-PDAUTO-594] a text whose first rows are out of sight reads draft, under an older prompt too, in a session with a name, and with the cursor moved up in it", func(t *testing.T) {
		echoes := 0
		for name, screen := range hiddenTexts(t) {
			if slices.ContainsFunc(screen.Lines, func(line string) bool { return strings.HasPrefix(line, "❯") }) {
				echoes++
			}
			verdict := ReadScreen(claude, screen)
			if verdict.State != StateDraft || !verdict.Drafted {
				t.Errorf("%s reads %q, drafted %v:\n%s", name, verdict.State, verdict.Drafted, strings.Join(screen.Lines, "\n"))
			}
			if shown, known := BoxShown(claude, screen); shown || !known {
				t.Errorf("%s: an empty box to type into: %v, %v", name, shown, known)
			}
			for y := screen.CursorY; y > 0 && !strings.Contains(screen.Lines[y], "↑"); y-- {
				if moved := (Screen{Lines: screen.Lines, CursorX: 2, CursorY: y}); ReadScreen(claude, moved).State != StateDraft {
					t.Errorf("%s with the cursor at the start of row %d reads %q", name, y, ReadScreen(claude, moved).State)
				}
			}
		}
		if echoes < 3 {
			t.Errorf("%d screens show an older prompt: the case this is about is hardly there", echoes)
		}
	})

	t.Run("[TC-PDAUTO-594] no other recorded screen of any CLI has such a box, nor one whose cursor is outside of it", func(t *testing.T) {
		for _, name := range []string{"cl353-draft-above-taken", "cl353-idle", "cl353-idle-50", "cl353-busy", "cl353-draft", "cl353-draft-wrapped-50", "cl353-menu-config", "cx179-menu-status"} {
			if HiddenAbove(loadScreen(t, name)) {
				t.Errorf("%s has one", name)
			}
		}
		box := loadScreen(t, "cl353-draft-above")
		below := Screen{Lines: append(slices.Clone(box.Lines), "❯ "), CursorX: 2, CursorY: len(box.Lines)}
		on := Screen{Lines: box.Lines, CursorX: 0, CursorY: slices.IndexFunc(box.Lines, func(line string) bool { return strings.Contains(line, "↑") })}
		for name, screen := range map[string]Screen{"a prompt below the box": below, "the cursor on the rule": on, "no cursor": {Lines: box.Lines, CursorX: -1, CursorY: -1}, "the cursor below the screen": {Lines: box.Lines, CursorY: len(box.Lines)}} {
			if HiddenAbove(screen) {
				t.Errorf("%s: read as such a box", name)
			}
		}
	})

	t.Run("[TC-PDAUTO-594] the box holds a text it shows the end of when the rows out of sight are as many as the rest fills", func(t *testing.T) {
		for name, text := range longPrompts() {
			screen := loadScreen(t, name)
			if !BoxHolds(claude, screen, text) {
				rule, hidden := hiddenTop(screen)
				t.Errorf("%s: not known; %d rows out of sight and %d in it, %d by the text", name, hidden, screen.CursorY-rule, wrappedRows(text, 54))
			}
			// Another text that ends alike: what is more, or less, stands out of sight.
			runes := []rune(text)
			for what, other := range map[string]string{"a line more": "And one more line.\n" + text, "a row more": strings.Repeat("x ", 60) + text, "without its first rows": string(runes[120:])} {
				if !EndShown(screen, other) {
					t.Fatalf("%s, %s: the end does not show, so this tests nothing", name, what)
				}
				if BoxHolds(claude, screen, other) {
					t.Errorf("%s: %s is known as the text in the box", name, what)
				}
			}
			if BoxHolds(claude, screen, text+"x") || BoxHolds(claude, screen, "") {
				t.Errorf("%s: a text that does not end so is known", name)
			}
		}
	})

	t.Run("[TC-PDAUTO-594] the CLI's interrupt notice above such a box is seen", func(t *testing.T) {
		box := loadScreen(t, "cl353-draft-above")
		rule := slices.IndexFunc(box.Lines, func(line string) bool { return strings.Contains(line, "↑") })
		for what, above := range map[string][]string{"last": {"  ⎿  Interrupted · What should Claude do instead?", ""}, "earlier": {"  ⎿  Interrupted · What should Claude do instead?", "", "● ok", ""}} {
			screen := Screen{Lines: append(slices.Clone(above), box.Lines[rule:]...), CursorX: box.CursorX, CursorY: box.CursorY - rule + len(above)}
			if got := interruptedOnScreen(claude, screen); got != (what == "last") {
				t.Errorf("%s: %v", what, got)
			}
		}
	})

	t.Run("[TC-PDAUTO-594] rows break at spaces, inside a word wider than a row, and at each line's end", func(t *testing.T) {
		for _, c := range []struct {
			text  string
			width int
			want  int
		}{
			{"", 10, 1}, {"one", 10, 1}, {"one two three", 10, 2}, {"0123456789", 10, 1}, {"0123456789 a", 10, 2}, {"01234567890", 10, 2}, {"ab 0123456789", 10, 2},
			{"ab 01234567890", 10, 2}, {"a\n\nb", 10, 3}, {"a\n", 10, 2}, {"🚀🚀🚀🚀🚀🚀", 10, 2}, {"🚀🚀🚀", 3, 3}, {"one     ", 4, 1}, {"🚀", 1, 0}, {"a", 0, 0},
		} {
			if got := wrappedRows(c.text, c.width); got != c.want {
				t.Errorf("%s: %d rows, want %d", fmt.Sprintf("%q in %d columns", c.text, c.width), got, c.want)
			}
		}
	})
}
