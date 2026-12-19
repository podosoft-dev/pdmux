package activity

import (
	"regexp"
	"strings"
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
func BoxHolds(profile Profile, screen Screen, text string) bool {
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
	if !closed {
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
// 2026-12-19).
var moreAbove = regexp.MustCompile(`^─+ ↑ [1-9][0-9]* more ─+$`)

// wideByStyle is a character that a variation selector makes an emoji, and the spaces
// after it: the CLI takes it for two cells and a terminal may for one, which leaves one
// space more on the screen than in the text.
var wideByStyle = regexp.MustCompile("\uFE0F +")

// asDrawn is text as the box draws it. ⚠ A TAB IS FOUR SPACES THERE, whatever column it
// starts in and wherever the row breaks (Claude Code 2.1.353, 2026-12-20; five recordings
// are fixtures): a prompt with a tab never read as the one that was sent.
func asDrawn(text string) string { return strings.ReplaceAll(text, "\t", "    ") }

// EndShown says whether the CLI's input box shows the end of text and has its beginning
// out of sight above. The profile reads no draft there: the prompt's mark, which a draft
// is told by, is above as well. The rows from the cursor up to the box's top are joined as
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
	rest := strings.TrimRight(wideByStyle.ReplaceAllString(asDrawn(text), "\uFE0F"), " \n")
	for y := last; y >= 0; y-- {
		line := strings.TrimRight(screen.Lines[y], " ")
		if moreAbove.MatchString(line) {
			return y < last && rest != ""
		}
		row := wideByStyle.ReplaceAllString(strings.TrimLeft(line, " "), "\uFE0F")
		if !strings.HasSuffix(rest, row) {
			return false
		}
		rest = strings.TrimRight(rest[:len(rest)-len(row)], " \n")
	}
	return false
}
