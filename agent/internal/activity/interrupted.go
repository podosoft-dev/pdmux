package activity

import (
	"regexp"
	"strings"
)

// interruptNotices are what a CLI prints where a turn stopped short, by profile
// id (a built-in, or an organization's definition that replaces it, which runs
// the same CLI). judgeAI takes one as the evidence an idle screen needs before
// it overrules a hook that says the turn still runs.
//
// Measured with Claude Code 2.1.346 at 50 columns (2026-12-14): Escape during a
// tool, and Escape or "No" at a permission question, print
// `  ⎿  Interrupted · What should Claude do instead?` under the tool's row;
// Escape while the answer streams prints
// `∷ Interrupted · What should Claude do instead?`. Either stays the last thing
// above the input box until the next turn draws below it. A no-break space
// follows `⎿`, and a narrower screen wraps the sentence, so only its start is
// matched.
//
// ⚠ NOT A PROFILE RULE. A rule says what a screen means on its own; this line
// means something only beside a hook that says a turn runs, and the profile
// contract has no field for it.
var interruptNotices = map[string]*regexp.Regexp{
	"claude": regexp.MustCompile(`^[\s\x{00A0}]*(?:\S{1,2}[\s\x{00A0}]+)?Interrupted ·(?:[\s\x{00A0}]|$)`),
}

// noticeRows is how many rows of the last block above the input are searched:
// the notice and the lines a narrow screen wraps it onto.
const noticeRows = 3

// interruptedOnScreen is whether the profile's interrupt notice is the last
// thing drawn above the CLI's input box: the rows between them are blank or
// the box's border, and the notice is within the last noticeRows rows of the
// block just above.
//
// ⚠ LAST, NOT ANYWHERE. A notice from an earlier turn stays on screen above
// the next prompt and its answer; read anywhere, it would end every later turn
// whose screen looks idle (measured: the notice, then the next prompt's echo
// and its streamed answer, 2.1.346 at 50 columns).
func interruptedOnScreen(profile Profile, screen Screen) bool {
	notice := interruptNotices[profile.ID]
	top, _ := hiddenTop(screen)
	if top < 0 {
		top = inputRow(profile, screen) - 1
	}
	if notice == nil || top < 0 {
		return false
	}
	y := top - 1 // above the box's frame, which may hold the session's name
	for y >= 0 && (strings.TrimSpace(screen.Lines[y]) == "" || border(screen.Lines[y])) {
		y--
	}
	for rows := 0; y >= 0 && rows < noticeRows && strings.TrimSpace(screen.Lines[y]) != ""; y, rows = y-1, rows+1 {
		if notice.MatchString(screen.Lines[y]) {
			return true
		}
	}
	return false
}

// inputRow is the row of the CLI's input box: the last row the profile's prompt
// starts, with the top of the box's frame right above it. -1 when there is none.
//
// ⚠ THE PROMPT ALONE IS NOT THE INPUT BOX. Claude Code echoes each prompt with
// the same `❯ ` at the start of the row, and while a question, a permission or
// a plan is open the box is not drawn at all: the dialog takes its place. At 50
// columns the plan dialog's footer wraps (`… · esc to` / `cancel`), so the
// waiting rule does not see it, and a prompt's echo still on screen matches
// the idle rule (Claude Code 2.1.346, 2026-12-14). The border above tells the
// box from an echo, which has a blank row or text above it.
//
// ⚠ THE BORDER OF A SESSION WITH A NAME HOLDS THE NAME (`──── build the thing ─`,
// after `/rename` or with `--name`; Claude Code 2.1.353, 2026-12-19), so where the
// profile says what its frame looks like, that is what is looked for (BoxShown).
func inputRow(profile Profile, screen Screen) int {
	if profile.Prompt == nil {
		return -1
	}
	for y := len(screen.Lines) - 1; y > 0; y-- {
		if at := profile.Prompt.FindStringIndex(screen.Lines[y]); at != nil && at[0] == 0 {
			if frameTop(profile, screen.Lines[y-1]) {
				return y
			}
			return -1
		}
	}
	return -1
}

// frameTop is whether line is the top of the profile's input box; like a border,
// it may end in a replacement character where the terminal cut it.
func frameTop(profile Profile, line string) bool {
	if profile.Box != nil {
		return profile.Box.Top.MatchString(strings.TrimRight(line, " �"))
	}
	return border(line)
}

// border is whether a row is a horizontal rule: box-drawing lines and nothing
// else. A rule cut short by the terminal may end in a replacement character.
func border(line string) bool {
	line = strings.TrimRight(line, " �")
	if line == "" {
		return false
	}
	for _, r := range line {
		if r < '─' || r > '╿' {
			return false
		}
	}
	return true
}
