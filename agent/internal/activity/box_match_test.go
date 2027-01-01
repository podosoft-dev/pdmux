package activity

import (
	"slices"
	"strings"
	"testing"
)

func TestMatchBox(t *testing.T) {
	profiles := map[string]Profile{}
	for _, profile := range Builtin() {
		profiles[profile.ID] = profile
	}
	lines := strings.TrimSpace(strings.Repeat("a line of it\n", 41))
	const typed = "Create an empty file named codex-marker.txt using the shell."
	box := func(rows ...string) Screen {
		screen := returnedScreen(rows...)
		screen.CursorY += len(rows) - 1
		screen.CursorX = len([]rune(rows[len(rows)-1]))
		return screen
	}
	for _, c := range []struct {
		name, profile string
		screen        Screen
		text          string
		want          BoxMatch
	}{
		{"Codex, one line", "codex", loadScreen(t, "cx-draft"), typed, BoxIsText},
		{"Codex, one character less was sent", "codex", loadScreen(t, "cx-draft"), typed[:len(typed)-1], BoxIsOther},
		{"Codex, a text before it", "codex", loadScreen(t, "cx-draft"), typed[7:], BoxIsOther},
		{"Codex, two lines", "codex", loadScreen(t, "cx-draft-lines"), "Summarise issue 1.\nKeep it short.", BoxIsText},
		{"Codex, the end of more lines than its box shows", "codex", loadScreen(t, "cx180-draft-scrolled"), strings.TrimSpace(strings.Repeat("a line of it\n", 30)), BoxIsText},
		{"Codex, no more lines than show", "codex", loadScreen(t, "cx180-draft-scrolled"), strings.TrimSpace(strings.Repeat("a line of it\n", 8)), BoxIsOther},
		{"Codex, the end of another text", "codex", loadScreen(t, "cx180-draft-scrolled"), strings.Repeat("a line of it\n", 29) + "a line of is", BoxIsOther},
		{"Claude Code, three lines", "claude", loadScreen(t, "cl353-draft-pasted"), "line one\nline two\nline three", BoxIsText},
		{"forty lines folded", "claude", loadScreen(t, "cl353-draft-pasted-folded"), lines, BoxMayBeText},
		{"a text that is not folded, and a paste somebody else made", "claude", loadScreen(t, "cl353-draft-pasted-folded"), "go on", BoxIsOther},
		{"somebody's words before the folded paste", "claude", box("❯ half a thought [Pasted text #1 +40 lines]"), lines, BoxIsOther},
		{"and behind it", "claude", box("❯ [Pasted text #1 +40 lines] not"), lines, BoxIsOther},
		{"a folded paste with its own last words", "claude", box("❯ [Pasted text #1 +39 lines]a line of it"), lines, BoxMayBeText},
		{"a picture", "claude", box("❯ look at [Image #1]"), "look at /tmp/a.png", BoxMayBeText},
		{"a character that is drawn in another way", "claude", box("❯ done \u2714"), "done \u2714\ufe0f", BoxMayBeText},
		{"an empty box", "claude", loadScreen(t, "cl353-idle"), "go on", BoxUnclear},
		{"a CLI whose box has no known frame", "opencode", loadScreen(t, "oc-draft"), "go on", BoxUnclear},
	} {
		t.Run("[TC-PDCOORD-409] what the input box says of a text: "+c.name, func(t *testing.T) {
			if got := MatchBox(profiles[c.profile], c.screen, c.text); got != c.want {
				t.Errorf("%d, want %d", got, c.want)
			}
		})
	}

	t.Run("[TC-PDCOORD-409] what the CLI offers behind the cursor is not somebody's text, behind a command only", func(t *testing.T) {
		for text, want := range map[string]BoxMatch{"/compact": BoxMayBeText, "compact": BoxIsOther} {
			screen := box("❯ " + text + " [instructions]")
			screen.CursorX = len("  " + text)
			if got := MatchBox(profiles["claude"], screen, text); got != want {
				t.Errorf("%q: %d, want %d", text, got, want)
			}
		}
	})

	t.Run("[TC-PDCOORD-409] a box the window cuts off below is read as far as it shows", func(t *testing.T) {
		cut := box("❯ go on")
		cut.Lines = slices.Clone(cut.Lines[:cut.CursorY+1])
		for text, want := range map[string]BoxMatch{"go on": BoxIsText, "go": BoxIsOther} {
			if got := MatchBox(profiles["claude"], cut, text); got != want {
				t.Errorf("%q: %d, want %d", text, got, want)
			}
		}
	})
}
