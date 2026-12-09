package activity

import (
	"strings"

	"github.com/charmbracelet/x/ansi"
)

// Screen is a session's visible screen as plain text, with the cursor.
type Screen struct {
	Lines            []string
	CursorX, CursorY int
}

// ScreenVerdict is what a profile's rules read off a screen.
type ScreenVerdict struct {
	// State is empty when no rule matched: the screen is not one this profile
	// recognises, which is not the same as idle.
	State         string
	Model, Effort string
}

// ReadScreen applies a profile's rules to a screen.
//
// A prompt with text left of the cursor is a draft only when nothing more
// urgent is on screen: a question waiting for an answer, or a running turn the
// text will be queued behind.
func ReadScreen(profile Profile, screen Screen) ScreenVerdict {
	var verdict ScreenVerdict
	for _, rule := range profile.Rules {
		if anyLine(screen.Lines, func(line string) bool { return rule.Pattern.MatchString(line) }) {
			verdict.State = rule.State
			break
		}
	}
	if (verdict.State == StateIdle || verdict.State == "") && drafting(profile, screen) {
		verdict.State = StateDraft
	}
	if profile.Model != nil {
		for _, line := range screen.Lines {
			match := profile.Model.FindStringSubmatch(line)
			if match == nil {
				continue
			}
			for i, name := range profile.Model.SubexpNames() {
				switch name {
				case "model":
					verdict.Model = strings.TrimSpace(match[i])
				case "effort":
					verdict.Effort = strings.TrimSpace(match[i])
				}
			}
			break
		}
	}
	return verdict
}

func anyLine(lines []string, match func(string) bool) bool {
	for _, line := range lines {
		if match(line) {
			return true
		}
	}
	return false
}

// drafting is whether the cursor sits on the input row after typed text. An
// empty prompt keeps the cursor at the start, before any placeholder.
func drafting(profile Profile, screen Screen) bool {
	if profile.Prompt == nil || screen.CursorY < 0 || screen.CursorY >= len(screen.Lines) {
		return false
	}
	row := screen.Lines[screen.CursorY]
	prefix := profile.Prompt.FindStringIndex(row)
	if prefix == nil || prefix[0] != 0 {
		return false
	}
	// The cursor is a cell column; wide glyphs take two cells.
	left := ansi.Truncate(row, screen.CursorX, "")
	if len(left) <= prefix[1] {
		return false
	}
	return strings.TrimSpace(left[prefix[1]:]) != ""
}
