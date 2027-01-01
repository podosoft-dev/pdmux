package activity

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/charmbracelet/x/ansi"
)

// sentKept bounds how many terminals the observer remembers a sent text for; the
// one written longest ago goes first.
const sentKept = 64

// sentText is the last text a dispatch typed into one terminal.
type sentText struct {
	text string
	seq  uint64
}

// NoteSent records the text a dispatch is typing into the terminal key: the last
// text sent there, which a stop key may leave in the CLI's input box (SentText).
// ⚠ IT CAN HOLD SECRETS, as a prompt can: it stays in this process, never in a
// log, a file or a frame. Only whether a box holds it leaves (BoxHolds).
func (o *Observer) NoteSent(key, text string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.sent == nil {
		o.sent = make(map[string]sentText)
	}
	o.sentSeq++
	o.sent[key] = sentText{text: text, seq: o.sentSeq}
	for len(o.sent) > sentKept {
		oldest, first := "", true
		for k, v := range o.sent {
			if first || v.seq < o.sent[oldest].seq {
				oldest, first = k, false
			}
		}
		delete(o.sent, oldest)
	}
}

// SentText is the last text a dispatch typed into the terminal key since this
// observer began, "" when none.
func (o *Observer) SentText(key string) string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.sent[key].text
}

// BoxHolds says whether the CLI's input box on screen holds exactly text: the
// box's rows from its prompt row (inputRow) to the border under it, the prompt
// mark taken off the first. Rows are joined as the CLI wrapped them: where one
// row ends and the next begins, any run of spaces and line breaks in text, none
// included, stands for the break, and the indent that starts a row is the box's.
// A tab is the four spaces it is drawn as (asDrawn). Every other character must be the
// same. false when there is no input box, or no border closes it within the screen.
//
// ⚠ IT IS EXACT ON PURPOSE. A stop key that left the run's own prompt in the box
// (Claude Code 2.1.351 does so when the key comes before its first output) is
// told from a person's text by this alone where the session has no record of
// a person's typing: one character more or less is somebody's text.
//
// Where the box has the beginning out of sight (hiddenTop), every character that shows
// has to be the text's, and the rule has to count as many rows as the rest of text fills.
// A change up there that leaves the count as it is cannot be seen.
func BoxHolds(profile Profile, screen Screen, text string) bool {
	if rule, hidden := hiddenTop(screen); rule >= 0 {
		width := ansi.StringWidth(strings.TrimRight(screen.Lines[rule], " ")) - boxMargin
		return EndShown(screen, text) && wrappedRows(text, width) == hidden+screen.CursorY-rule
	}
	top := inputRow(profile, screen)
	if top < 0 || text == "" {
		return false
	}
	var rows []string
	closed := false
	for y := top; y < len(screen.Lines); y++ {
		line := screen.Lines[y]
		if y > top && border(line) {
			closed = true
			break
		}
		if y == top {
			line = line[profile.Prompt.FindStringIndex(line)[1]:]
		} else {
			line = strings.TrimLeft(line, " ")
		}
		rows = append(rows, strings.TrimRight(line, " "))
	}
	// Codex's box top also matches the echo of a prompt it took. The box is where the cursor is: with a
	// person's `!` command open below, another Enter for the echo would run that.
	if !closed || screen.CursorY < top || screen.CursorY >= top+len(rows) {
		return false
	}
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

// moreAbove is the top rule of Claude Code's input box while the text in it has more
// rows than the box shows: it says how many are out of sight above, the one with the
// prompt's mark among them. The box shows half the window's rows less five, and three at
// least; a paste stays open in it up to 800 characters and is folded above that (2.1.353,
// 2026-12-19). The name of a session that has one ends it, as it ends the plain rule.
//
// ⚠ A NAME CAN LEAVE NO ROOM FOR THE RULE BEFORE IT: `─── ↑ 5 more  name… ─`, with two spaces and
// no `─` between, in a pane not much wider than the name (2.1.358, 2027-01-01). Without this shape
// a text in that box read as an empty one: a prompt was pasted and never submitted.
var moreAbove = regexp.MustCompile(`^─+ ↑ ([1-9][0-9]*) more (?:─+(?: \S.* ─+)?| \S.* ─+)$`)

// hiddenTop is the row of that rule, with the cursor in the rows of text below it, and how
// many rows it says are out of sight. -1 when the cursor is in no such box. The box's
// rows are indented or blank; anything else at the left edge is not its text.
func hiddenTop(screen Screen) (row, hidden int) {
	if screen.CursorY >= len(screen.Lines) {
		return -1, 0
	}
	for y := screen.CursorY; y >= 0; y-- {
		line := strings.TrimRight(screen.Lines[y], " ")
		if match := moreAbove.FindStringSubmatch(line); match != nil && y < screen.CursorY {
			hidden, _ = strconv.Atoi(match[1])
			return y, hidden
		}
		if line != "" && !strings.HasPrefix(line, " ") {
			return -1, 0
		}
	}
	return -1, 0
}

// HiddenAbove says that the CLI's input box has the beginning of the text in it out of sight.
func HiddenAbove(screen Screen) bool {
	row, _ := hiddenTop(screen)
	return row >= 0
}

// boxMargin is how many columns of the box its text leaves free: the prompt's mark and the
// space after it, and as many on the right (Claude Code 2.1.353, 2026-12-19).
const boxMargin = 4

var wordsAndSpaces = regexp.MustCompile(`\s+|\S+`)

// wrappedRows is how many rows of width columns the box fills with text: a row breaks at
// spaces, and inside a word that is wider than a row. 0 when there is no width.
func wrappedRows(text string, width int) int {
	if width <= 0 {
		return 0
	}
	rows := 0
	for _, line := range strings.Split(asDrawn(text), "\n") {
		rows++
		used := 0
		for _, part := range wordsAndSpaces.FindAllString(line, -1) {
			wide := ansi.StringWidth(part)
			if used+wide <= width {
				used += wide
				continue
			}
			if strings.TrimSpace(part) == "" {
				used = width // the spaces a row ends in are not carried to the next
				continue
			}
			if used > 0 && wide <= width {
				rows, used = rows+1, wide
				continue
			}
			for part != "" {
				fits := ansi.Truncate(part, width-used, "")
				if part = part[len(fits):]; part == "" {
					used += ansi.StringWidth(fits)
					break
				}
				if fits == "" && used == 0 {
					return 0 // a character wider than the row
				}
				rows, used = rows+1, 0
			}
		}
	}
	return rows
}

// wideByStyle is a character that a variation selector makes an emoji, and the spaces
// after it: the CLI takes it for two cells and a terminal may for one, which leaves one
// space more on the screen than in the text.
var wideByStyle = regexp.MustCompile("\uFE0F +")

// asDrawn is text as the box draws it. ⚠ A TAB IS FOUR SPACES THERE, whatever column it
// starts in and wherever the row breaks (Claude Code 2.1.353, 2026-12-20; five recordings
// are fixtures): a prompt with a tab never read as the one that was sent.
func asDrawn(text string) string { return strings.ReplaceAll(text, "\t", "    ") }

// EndShown says whether the CLI's input box shows the end of text and has its beginning
// out of sight above. The rows from the cursor up to the box's top are joined as
// BoxHolds joins them, and the first may start anywhere in text; the box has to end right
// below the cursor, or the window does (2.1.353 at 10 rows).
//
// ⚠ EVERY CHARACTER THAT SHOWS. This is what lets a dispatch press Enter on a box whose
// beginning nobody can see: one character that was not sent is a text the dispatch knows
// nothing about.
func EndShown(screen Screen, text string) bool {
	last := screen.CursorY
	if last < 0 || last >= len(screen.Lines) || last+1 < len(screen.Lines) && !border(screen.Lines[last+1]) {
		return false
	}
	for y := last; y >= 0; y-- {
		if moreAbove.MatchString(strings.TrimRight(screen.Lines[y], " ")) {
			rest, ok := beforeRows(screen.Lines[y+1:last+1], text)
			return ok && y < last && rest != ""
		}
	}
	return false
}

// beforeRows is what is left of text before the part that rows show, which has to be its
// end. Rows are joined as BoxHolds joins them; ok is false when a character is another one.
func beforeRows(rows []string, text string) (rest string, ok bool) {
	rest = strings.TrimRight(wideByStyle.ReplaceAllString(asDrawn(text), "\uFE0F"), " \n")
	for i := len(rows) - 1; i >= 0; i-- {
		row := wideByStyle.ReplaceAllString(strings.Trim(rows[i], " "), "\uFE0F")
		if !strings.HasSuffix(rest, row) {
			return "", false
		}
		rest = strings.TrimRight(rest[:len(rest)-len(row)], " \n")
	}
	return rest, true
}

// RowsShow says whether rows of a dialog show exactly text, as the CLI wrapped it, or else
// its end and nothing more, which is what a window too small for it shows. Blank rows alone
// show nothing.
//
// Any run of spaces and tabs counts as one space: a tab is not the box's four spaces in a
// question's row (five behind three characters, Claude Code 2.1.353, 2026-12-20).
func RowsShow(rows []string, text string) (whole, end bool) {
	shown := make([]string, len(rows))
	for i, row := range rows {
		shown[i] = blanks.ReplaceAllString(row, " ")
	}
	rest, ok := beforeRows(shown, blanks.ReplaceAllString(text, " "))
	if !ok || strings.TrimSpace(strings.Join(shown, "")) == "" {
		return false, false
	}
	return rest == "", rest != ""
}

var blanks = regexp.MustCompile(`[ \t]+`)
