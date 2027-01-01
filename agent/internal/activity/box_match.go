package activity

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/charmbracelet/x/ansi"
)

// BoxMatch is what the CLI's input box says of a text that was typed into it (MatchBox).
type BoxMatch int

const (
	// BoxUnclear: no text shows in the box, or the box cannot be read on this CLI's screen.
	BoxUnclear BoxMatch = iota
	// BoxIsText: it holds the text, every character that shows.
	BoxIsText
	// BoxMayBeText: it holds something the text can look like, and the screen cannot say more.
	BoxMayBeText
	// BoxIsOther: it holds another text, one with more or less in it included.
	BoxIsOther
)

// MatchBox compares what stands in the input box the cursor is in with text. Only a CLI
// whose box has a known frame (Profile.Box) is read where BoxHolds does not know it already.
//
// BoxMayBeText are the texts a CLI draws as something else: a paste folded to a mark, a
// command or a mention with its completion behind the cursor, and characters a terminal may
// draw in another way than they were sent (a tab elsewhere than in Claude Code, a joined emoji).
func MatchBox(profile Profile, screen Screen, text string) BoxMatch {
	if HiddenAbove(screen) {
		if EndShown(screen, text) {
			return BoxIsText
		}
		return BoxIsOther
	}
	if BoxHolds(profile, screen, text) {
		return BoxIsText
	}
	rows, cursor := boxRows(profile, screen)
	if rows == nil {
		return BoxUnclear
	}
	if rowsHold(rows, text) || scrolledTo(rows, screen, cursor, text) {
		return BoxIsText
	}
	if completes(text) {
		typed := ansi.Truncate(cursorRow(screen), screen.CursorX, "")
		if cursor == 0 {
			typed = cutMark(profile, typed)
		} else {
			typed = strings.TrimLeft(typed, " ")
		}
		if rowsHold(append(slices.Clone(rows[:cursor]), strings.TrimRight(typed, " ")), text) {
			return BoxMayBeText
		}
	}
	if folds(profile, text) && foldedAs(rows, text) || !drawnPlain(profile, text) {
		return BoxMayBeText
	}
	return BoxIsOther
}

// boxRows is the text of the input box the cursor is in, without the prompt's mark and the
// indent of its rows, and which of them has the cursor. nil where there is no text up to the
// cursor, or the rows above it do not lead to the top of a box.
func boxRows(profile Profile, screen Screen) (rows []string, cursor int) {
	if profile.Box == nil || !drafting(profile, screen) {
		return nil, 0
	}
	top := screen.CursorY
	for ; top >= 0; top-- {
		line := screen.Lines[top]
		if at := profile.Prompt.FindStringIndex(line); at != nil && at[0] == 0 {
			break
		}
		if line != "" && !strings.HasPrefix(line, " ") {
			return nil, 0
		}
	}
	if top < 0 || top > 0 && !frameTop(profile, screen.Lines[top-1]) {
		return nil, 0
	}
	for y := top; y < len(screen.Lines); y++ {
		line := strings.TrimRight(screen.Lines[y], " ")
		if y > screen.CursorY && (border(line) || profile.Box.Bottom.MatchString(line)) {
			break
		}
		if y == top {
			line = cutMark(profile, line)
		} else {
			line = strings.TrimLeft(line, " ")
		}
		rows = append(rows, line)
	}
	return rows, screen.CursorY - top
}

// scrolledTo says whether rows are the end of text in Codex's box, which marks the first row it
// shows with the prompt's mark and, in the last column, an arrow up while more stands above
// (0.180.0, 2027-01-01). Every character that shows has to be the text's, as in EndShown.
func scrolledTo(rows []string, screen Screen, cursor int, text string) bool {
	top := screen.CursorY - cursor
	first, arrow := strings.CutSuffix(rows[0], " ↑")
	if !arrow || top == 0 || ansi.StringWidth(strings.TrimRight(screen.Lines[top], " ")) != ansi.StringWidth(strings.TrimRight(screen.Lines[top-1], " ")) {
		return false
	}
	rest, ok := beforeRows(append([]string{first}, rows[1:]...), text)
	return ok && rest != ""
}

// cutMark is the prompt's row without its mark.
func cutMark(profile Profile, row string) string {
	if at := profile.Prompt.FindStringIndex(row); at != nil {
		return row[at[1]:]
	}
	return ""
}

// rowsHold says whether rows of an input box are text, as the CLI wrapped it (BoxHolds).
func rowsHold(rows []string, text string) bool {
	rest := asDrawn(text)
	for i, row := range rows {
		if i > 0 {
			rest = strings.TrimLeft(rest, " \n")
		}
		if !strings.HasPrefix(rest, row) {
			return false
		}
		rest = rest[len(row):]
	}
	return strings.TrimRight(rest, " \n") == ""
}

// completes says that a CLI may offer how to go on behind text: a command, or a mention last.
func completes(text string) bool {
	words := strings.Fields(text)
	return len(words) > 0 && (words[0][0] == '/' || strings.ContainsRune("/@$", rune(words[len(words)-1][0])))
}

// foldMark is what a CLI shows for a paste it folded, or for a picture a pasted path names,
// without the blanks: `[Pasted text #1 +40 lines]`, `[Pasted Content 1204 chars]`, `[Image #1]`.
var foldMark = regexp.MustCompile(`\[(?:Pasted|Image|\.\.\.Truncated)[^\[\]]*\]`)

var picture = regexp.MustCompile(`(?i)\.(?:png|jpe?g|gif|webp)\b`)

// foldsAbove is how many characters a paste of one line has to have before the CLI folds it,
// by profile id (Claude Code 2.1.353, 2026-12-19). One that is not here may fold any.
var foldsAbove = map[string]int{"claude": 800}

func folds(profile Profile, text string) bool {
	above, known := foldsAbove[profile.ID]
	return !known || utf8.RuneCountInString(text) > above || strings.Contains(strings.TrimSpace(text), "\n") || picture.MatchString(text)
}

// foldedAs says whether rows are text with a part of it, or all, folded: what stands around
// the marks has to be the text's own beginning and end.
func foldedAs(rows []string, text string) bool {
	parts := foldMark.Split(withoutBlanks(strings.Join(rows, " ")), -1)
	first, last := parts[0], parts[len(parts)-1]
	rest := withoutBlanks(text)
	return len(parts) > 1 && len(rest) > len(first)+len(last) && strings.HasPrefix(rest, first) && strings.HasSuffix(rest, last)
}

func withoutBlanks(text string) string { return strings.Join(strings.Fields(text), "") }

// drawnPlain says that each character of text shows on the screen as it was sent.
func drawnPlain(profile Profile, text string) bool {
	for _, r := range text {
		if r == '\n' || r == '\t' && profile.ID == "claude" {
			continue
		}
		if !unicode.IsPrint(r) || unicode.Is(unicode.M, r) {
			return false
		}
	}
	return true
}
