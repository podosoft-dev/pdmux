package activity

import (
	"slices"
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
	end := lastRows(screen.Lines)
	for _, rule := range profile.Rules {
		if anyLine(screen.Lines, func(line string) bool { return rule.Pattern.MatchString(line) }) || rule.State == StateWaiting && rule.Pattern.MatchString(end) {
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

// lastRows is the last row with text joined to the one right above it, or "".
//
// ⚠ A NARROW PANE WRAPS A QUESTION'S LAST HINT. Claude Code 2.1.353 (2026-12-19) ends
// a plan at 50 columns and a question with several answers at 30 in `· esc to` and
// `cancel`, and the prompt's echo above them read idle. A question is drawn last, with
// no input box below it, so only there are two rows read as one: above an input box the
// same words are an answer's.
func lastRows(lines []string) string {
	last := len(lines) - 1
	for last >= 0 && strings.TrimSpace(lines[last]) == "" {
		last--
	}
	if last < 1 {
		return ""
	}
	return strings.TrimRight(lines[last-1], " ") + " " + strings.TrimSpace(lines[last])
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
	row := cursorRow(screen)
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

// DraftText is what stands in the CLI's input box up to the cursor, as it is drawn: the
// rows from the prompt to the cursor's. "" when the cursor is in no such text. Two looks
// at one text give the same, also where the CLI shows a paste as `[Pasted text #1]`.
func DraftText(profile Profile, screen Screen) string {
	if !drafting(profile, screen) {
		return ""
	}
	rows := []string{ansi.Truncate(cursorRow(screen), screen.CursorX, "")}
	for y := screen.CursorY; y >= 0; y-- {
		if y < screen.CursorY {
			rows = append(rows, strings.TrimRight(screen.Lines[y], " "))
		}
		if prefix := profile.Prompt.FindStringIndex(screen.Lines[y]); prefix != nil && prefix[0] == 0 || y < screen.CursorY && (border(screen.Lines[y]) || moreAbove.MatchString(strings.TrimRight(screen.Lines[y], " "))) {
			break
		}
	}
	slices.Reverse(rows)
	return strings.TrimRight(strings.Join(rows, "\n"), " \n")
}

// belowPrompt is whether the cursor is on a continuation row of the input: the
// rows up to the prompt are all indented or blank, as a wrapped or multi-line
// draft is drawn. A border, or anything else at the left edge, ends the input.
//
// ⚠ THE PROMPT'S ROW CAN BE OUT OF SIGHT. Claude Code shows the last rows of a long text
// under a rule that counts the others (hiddenTop), and where an older prompt's echo stood
// above, a person's text read as idle (2.1.353, 2026-12-19).
func belowPrompt(profile Profile, screen Screen) bool {
	if HiddenAbove(screen) {
		return true
	}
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
