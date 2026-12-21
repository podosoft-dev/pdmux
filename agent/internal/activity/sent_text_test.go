package activity

import (
	"strings"
	"testing"
)

// returnedScreen is Claude Code 2.1.351 at 120 columns 0.07 s after the stop key
// went in before its first output (2026-12-17, 09:51:42.815): the run's prompt is
// back in the input box, after the prompt mark and a no-break space.
func returnedScreen(box ...string) Screen {
	rule := strings.Repeat("─", 120)
	lines := []string{
		" ▐▛███▛█   Claude Code v2.1.351",
		"▝▜██████▀  Opus 5.5 · API Usage Billing",
		" ▝▝   ▝▝   ~/w/race",
		strings.Repeat(" ", 100) + "◐ medium · /effort",
		rule,
	}
	lines = append(lines, box...)
	lines = append(lines, rule, "  ⏸ manual mode on")
	return Screen{Lines: lines, CursorX: 2, CursorY: 5}
}

func claudeProfile(t *testing.T) Profile {
	t.Helper()
	for _, profile := range Builtin() {
		if profile.ID == "claude" {
			return profile
		}
	}
	t.Fatal("no claude profile")
	return Profile{}
}

func TestBoxHolds(t *testing.T) {
	claude := claudeProfile(t)
	const sent = "LAB:race-claude DLY=0.6"

	t.Run("[TC-PDAUTO-301] the run's own prompt put back in the box is the last text sent", func(t *testing.T) {
		if !BoxHolds(claude, returnedScreen("❯ "+sent), sent) {
			t.Fatal("the box holds exactly the text sent")
		}
	})

	t.Run("[TC-PDAUTO-301] one character more or less in the box, or in what was sent, is not it", func(t *testing.T) {
		for _, c := range []struct{ box, sent string }{
			{"❯ " + sent + "x", sent},
			{"❯ " + sent[:len(sent)-1], sent},
			{"❯ " + sent, sent + "!"},
			{"❯ " + strings.Replace(sent, "0.6", "0.7", 1), sent},
			{"❯ " + sent + " 🙂", sent},
		} {
			if BoxHolds(claude, returnedScreen(c.box), c.sent) {
				t.Fatalf("box %q holds %q", c.box, c.sent)
			}
		}
	})

	t.Run("[TC-PDAUTO-301] a long prompt the CLI wrapped over rows is the text sent, at a space or inside a word", func(t *testing.T) {
		long := "Read the failing test in tools and fix the cause, then run the whole file again 🙂 and report"
		if !BoxHolds(claude, returnedScreen("❯ Read the failing test in tools and fix the", "  cause, then run the whole file again 🙂 and report"), long) {
			t.Fatal("wrapped at a space")
		}
		if !BoxHolds(claude, returnedScreen("❯ Read the failing test in tools and fix the cau", "  se, then run the whole file again 🙂 and report"), long) {
			t.Fatal("wrapped inside a word")
		}
		if BoxHolds(claude, returnedScreen("❯ Read the failing test in tools and fix the", "  cause, then run the whole file again 🙂 and reports"), long) {
			t.Fatal("a wrapped box with one character more holds the text")
		}
		if BoxHolds(claude, returnedScreen("❯ Read the failing test in tools and fix thecause, then run the whole file again 🙂 and report"), long) {
			t.Fatal("a space missing inside a row is another text")
		}
	})

	t.Run("[TC-PDAUTO-301] a tab in the text sent is the four spaces the CLI draws", func(t *testing.T) {
		const tabbed = "if x {\n\treturn\t1\n}"
		for row, same := range map[string]bool{"      return    1": true, "      return   1": false, "      return 1": false} {
			if got := BoxHolds(claude, returnedScreen("❯ if x {", row, "  }"), tabbed); got != same {
				t.Errorf("%q: %v, want %v", row, got, same)
			}
		}
	})

	t.Run("[TC-PDAUTO-301] no input box, or one no border closes, holds nothing", func(t *testing.T) {
		open := returnedScreen("❯ " + sent)
		open.Lines = open.Lines[:6]
		if BoxHolds(claude, open, sent) {
			t.Fatal("a box with no border under it")
		}
		echo := returnedScreen("❯ " + sent)
		echo.Lines[4] = ""
		if BoxHolds(claude, echo, sent) {
			t.Fatal("a prompt's echo is not the input box")
		}
	})
}

func TestSentText(t *testing.T) {
	t.Run("[TC-PDAUTO-301] the last text sent is kept per terminal, and only so many terminals", func(t *testing.T) {
		o := NewObserver(Options{TranscriptRoots: []string{}})
		o.NoteSent("t-1", "first")
		o.NoteSent("t-1", "second")
		o.NoteSent("t-2", "other")
		if o.SentText("t-1") != "second" || o.SentText("t-2") != "other" || o.SentText("t-3") != "" {
			t.Fatalf("kept %q %q %q", o.SentText("t-1"), o.SentText("t-2"), o.SentText("t-3"))
		}
		for i := range sentKept {
			o.NoteSent("k-"+string(rune('a'+i%26))+string(rune('a'+i/26)), "x")
		}
		if o.SentText("t-1") != "" || o.SentText("k-aa") != "x" {
			t.Fatal("the terminal written longest ago is not the one forgotten")
		}
	})
}
