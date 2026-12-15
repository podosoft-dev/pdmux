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
	// PermissionMode is the mode whose `shown` row is on the screen; empty when
	// none is, which for Claude Code is its manual mode.
	PermissionMode string
	// Drafted: text typed in the CLI's input box, whatever the state (answer.go).
	Drafted bool
	// Read: a screen was read; false when none could be.
	Read bool
	// Boxed: the profile has a rule for its input box, so Drafted false means
	// an empty box.
	Boxed bool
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
	verdict.Read, verdict.Boxed, verdict.Drafted = true, profile.Prompt != nil, drafting(profile, screen)
	if (verdict.State == StateIdle || verdict.State == "") && verdict.Drafted {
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
	verdict.PermissionMode = shownMode(profile, screen)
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

// draftRows is how far above the cursor a draft's prompt row may be.
const draftRows = 64

// drafting is whether the cursor sits in the input after typed text. An empty
// prompt keeps the cursor at the start, before any placeholder.
//
// ⚠ THE CURSOR'S ROW IS NOT ALWAYS THE PROMPT'S. A draft of two lines, or one
// long line wrapped, leaves the cursor on an indented row below the prompt
// (Claude Code 2.1.340, Codex 0.175.0), and reading only the cursor's row called
// that an empty prompt: a person's half-typed text read as idle, the state a
// dispatch pastes into.
func drafting(profile Profile, screen Screen) bool {
	if profile.Prompt == nil || screen.CursorY < 0 || screen.CursorY >= len(screen.Lines) {
		return false
	}
	row := screen.Lines[screen.CursorY]
	// A screen read as text loses its trailing blanks, and with them the space
	// after an empty prompt (`  ┃`, not `  ┃  `); the cursor's cell was there.
	if width := ansi.StringWidth(row); width < screen.CursorX {
		row += strings.Repeat(" ", screen.CursorX-width)
	}
	prefix := profile.Prompt.FindStringIndex(row)
	if prefix == nil || prefix[0] != 0 {
		return belowPrompt(profile, screen)
	}
	// The cursor is a cell column; wide glyphs take two cells.
	left := ansi.Truncate(row, screen.CursorX, "")
	if len(left) <= prefix[1] {
		return false
	}
	return strings.TrimSpace(left[prefix[1]:]) != ""
}

// belowPrompt is whether the cursor is on a continuation row of the input: the
// rows up to the prompt are all indented or blank, as a wrapped or multi-line
// draft is drawn. A border, or anything else at the left edge, ends the input.
func belowPrompt(profile Profile, screen Screen) bool {
	for y := screen.CursorY; y >= 0 && screen.CursorY-y <= draftRows; y-- {
		row := screen.Lines[y]
		if y < screen.CursorY {
			if prefix := profile.Prompt.FindStringIndex(row); prefix != nil && prefix[0] == 0 {
				return true
			}
		}
		if row != "" && !strings.HasPrefix(row, " ") {
			return false
		}
	}
	return false
}
