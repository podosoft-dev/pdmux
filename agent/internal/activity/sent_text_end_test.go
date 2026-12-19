package activity

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// longPrompts are the texts the screens cl353-draft-above* were recorded with, pasted into
// Claude Code 2.1.353 at 58 columns and 15 rows, or the size the screen's header says: the
// input box shows the last rows of each and says how many are above them.
func longPrompts() map[string]string {
	cut := func(text string, n int) string { return strings.TrimSpace(string([]rune(text)[:n])) }
	var words, wide, emoji strings.Builder
	for i := range 100 {
		fmt.Fprintf(&words, "word%03d ", i)
		fmt.Fprintf(&wide, "%d번 파일을 먼저 읽고 바뀐 것을 짧게 적어 주세요. ", i)
		fmt.Fprintf(&emoji, "%d번 파일을 먼저 읽고 바뀐 것을 짧게 적어 주세요 👩‍💻 ✔️ 🚀. ", i)
	}
	forty := cut(words.String(), 40*8)
	var tabbed strings.Builder
	for i := range 30 {
		fmt.Fprintf(&tabbed, "c%02d\t", i)
	}
	return map[string]string{
		"cl353-draft-above":           cut(words.String(), 399) + ".",
		"cl353-draft-above-wide":      cut(wide.String(), 599) + ".",
		"cl353-draft-above-short":     cut(wide.String(), 799) + ".",
		"cl353-draft-above-110":       cut(wide.String(), 799) + ".",
		"cl353-draft-above-emoji":     cut(emoji.String(), 448) + "." + "🎉",
		"cl353-draft-above-tab-wide":  forty + "\n한글\t표의 칸\n이름\t값\t단위.",
		"cl353-draft-above-tab-wrap":  forty + "\n" + strings.TrimSpace(tabbed.String()) + ".",
		"cl353-draft-above-tab-cells": forty + "\na\tb\tab\tc\tabc\td\tabcd\te\tabcde\tf\tabcdefg\th\n\tindented\t\ttwo \t spaces.",
		"cl353-draft-above-tab-ends":  forty + "\nends with a tab\t\n\t\tlast.",
		"cl353-draft-above-tab-wraps": forty + "\n" + strings.Repeat("abcdefgh ", 5) + "abcdef\tnext\tand " + strings.TrimSpace(strings.Repeat("abcdefgh ", 5)) + "\tafter.",
		"cl353-draft-above-unbroken":  strings.Repeat("abcdefghij", 75),
		"cl353-draft-above-lines":     cut(words.String(), 349) + ".\n" + cut(words.String(), 349) + ".",
	}
}

func TestEndShown(t *testing.T) {
	t.Run("[TC-PDAUTO-517] a tab is four spaces on the screen, and no other number of them", func(t *testing.T) {
		const name = "cl353-draft-above-tab-wide"
		text, screen := longPrompts()[name], loadScreen(t, name)
		for what, same := range map[string]bool{"값    단위": true, "값   단위": false, "값     단위": false, "값 단위": false, "값\t단위": false} {
			changed := Screen{CursorX: screen.CursorX, CursorY: screen.CursorY, Lines: slices.Clone(screen.Lines)}
			changed.Lines[screen.CursorY] = "  이름    " + what + "."
			if got := EndShown(changed, text); got != same {
				t.Errorf("%q: %v, want %v", what, got, same)
			}
		}
	})

	for name, text := range longPrompts() {
		screen := loadScreen(t, name)
		t.Run("[TC-PDAUTO-516] "+name+" shows the end of the text that was sent", func(t *testing.T) {
			if !EndShown(screen, text) {
				t.Errorf("not known as the end of %q:\n%s", text, strings.Join(screen.Lines, "\n"))
			}
		})

		t.Run("[TC-PDAUTO-517] "+name+" with any one character that shows another is not the text's end", func(t *testing.T) {
			tried := 0
			for y := screen.CursorY; y > 0 && !strings.Contains(screen.Lines[y], "↑"); y-- {
				row := []rune(screen.Lines[y])
				for i, was := range row {
					if was == ' ' {
						continue // the CLI's own indent and breaks are spaces too
					}
					tried++
					changed := Screen{CursorX: screen.CursorX, CursorY: screen.CursorY, Lines: slices.Clone(screen.Lines)}
					first := i == 2 && strings.Contains(screen.Lines[y-1], "↑")
					for what, runes := range map[string][]rune{
						"another": append(append(slices.Clone(row[:i]), 'ª'), row[i+1:]...),
						"more":    slices.Insert(slices.Clone(row), i, 'ª'),
						"less":    slices.Delete(slices.Clone(row), i, i+1),
					} {
						if what == "less" && first {
							continue // a box that begins one character later shows the text's end too
						}
						if changed.Lines[y] = string(runes); EndShown(changed, text) {
							t.Errorf("%s at %d,%d: %q is known as the end of the text", what, i, y, changed.Lines[y])
						}
					}
				}
			}
			if tried < 35 {
				t.Errorf("only %d characters show", tried)
			}
		})
	}

	t.Run("[TC-PDAUTO-517] one character after the text, or a row below the cursor, is not the text's end", func(t *testing.T) {
		text, screen := longPrompts()["cl353-draft-above"], loadScreen(t, "cl353-draft-above")
		typed := Screen{CursorX: screen.CursorX + 1, CursorY: screen.CursorY, Lines: slices.Clone(screen.Lines)}
		typed.Lines[typed.CursorY] += "x"
		below := Screen{CursorX: screen.CursorX, CursorY: screen.CursorY, Lines: slices.Insert(slices.Clone(screen.Lines), screen.CursorY+1, "  and more")}
		for name, screen := range map[string]Screen{"a key typed after it": typed, "a row below the cursor": below} {
			if EndShown(screen, text) {
				t.Errorf("%s is known as the end", name)
			}
		}
	})

	t.Run("[TC-PDAUTO-517] no other recorded screen of Claude Code shows the end of one of these texts", func(t *testing.T) {
		for _, name := range []string{"cl353-draft-above-taken", "cl353-draft", "cl353-draft-pasted", "cl353-draft-pasted-folded", "cl353-draft-wrapped-50", "cl353-idle", "cl353-idle-short-4", "cl353-busy"} {
			for prompt, text := range longPrompts() {
				if EndShown(loadScreen(t, name), text) {
					t.Errorf("%s is known as the end of %s", name, prompt)
				}
			}
		}
	})
}
