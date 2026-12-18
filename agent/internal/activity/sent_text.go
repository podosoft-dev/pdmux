package activity

import "strings"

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
// Every other character must be the same. false when there is no input box, or
// no border closes it within the screen.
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
	rest := text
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
