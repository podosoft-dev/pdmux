package agent

import (
	"context"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// A dialog of several questions stays open while one of them is answered, and a question
// that takes several answers stays open until its Submit row is pressed. What the CLI asks
// is then the same before and after a text that went in, so the screen has to tell the two
// apart. Claude Code 2.1.353 at 100x30 and 58x15 (2026-12-20, fixtures cl353-row-*), after Enter:
//
//   - a question with one answer: its tab has a tick (`Folder ✔`) and the next question is in
//     front; after the last one it is the page that lists the answers, this one at its end;
//   - a question with several: the text stands in its row with a tick (`3. [✔] …`), and the
//     cursor is on the row without a number under it, `Submit` or in tabs `Next`.
//
// An Enter that broke the line, or that came after a person had moved to another row, shows
// neither.

// rowTick is the tick of an answered tab and of a chosen row.
const rowTick = "✔"

var (
	// tabsRow begins the row of tabs, which wraps in a narrow window and ends with Submit.
	tabsRow = regexp.MustCompile(`^ {2}Ask {2,}\S`)
	gaps    = regexp.MustCompile(` {2,}`)
	// numberedRow may have the cursor before its number, or the arrow of rows out of sight;
	// the bar stands before the rows of a long question.
	numberedRow = regexp.MustCompile(`^ *(?:[^\s│] +)?[1-9]\.(?: +(.*))?$`)
	firstRow    = regexp.MustCompile(`^\S +1\. `)
	// listedRow is the first row of an answer on the page that lists them, behind its tab's name.
	listedRow = regexp.MustCompile(`^ *[^ :][^:]*: +(.*)$`)
	ruleRow   = regexp.MustCompile(`^─{8,}$`)
)

// textRow is a text on its way into a row of a question that stays open when it is in.
type textRow struct {
	text, cursor string
	// asked is the screen before the text was typed, questions what the CLI asks there.
	asked     []string
	questions []protocol.MuxAskQuestion
	// held is whether the row under the cursor had exactly the text right before Enter, and
	// drawn the screen that said so.
	held  bool
	drawn []string
}

// textRow follows a text into the dialog asked. It is nil for a dialog that closes, or
// changes what is asked, with its answer, and every method says no for nil.
func (d dispatcher) textRow(asked dispatchLook, text string) *textRow {
	profile, ok := d.profile(asked.profile())
	if !ok || profile.Answers == nil || profile.Answers.Cursor == "" {
		return nil
	}
	row := &textRow{text: text, cursor: profile.Answers.Cursor, asked: asked.screen.Lines}
	if ask := asked.activity.Ask; ask != nil {
		row.questions = ask.Questions
		several := len(ask.Questions) == 1 && ask.Questions[0].Multi != nil && *ask.Questions[0].Multi
		if len(ask.Questions) < 2 && !several {
			return nil
		}
	}
	if !row.empty(asked.screen) || row.holds(asked.screen) {
		return nil // what the row says afterwards would prove nothing about the text to come
	}
	return row
}

// empty says whether the cursor is on a numbered row with nothing typed in it: an option,
// from which the CLI takes a paste to its text row, or that row at the start of its words.
// A tab answered in words before still has them, and a paste goes behind them.
func (r *textRow) empty(screen activity.Screen) bool {
	if screen.CursorY < 0 || screen.CursorY >= len(screen.Lines) {
		return false
	}
	line := strings.TrimRight(screen.Lines[screen.CursorY], " ")
	words, _, ok := r.numbered(line)
	return ok && strings.HasPrefix(strings.TrimLeft(line, " "), r.cursor) &&
		screen.CursorX <= utf8.RuneCountInString(line)-utf8.RuneCountInString(words)
}

// shown waits until the row under the cursor has the text, for as long as keys get to change
// the screen. ⚠ ENTER IS PRESSED EITHER WAY, as before; without this look, a screen that
// moved on is not called the text's doing: a person can have gone to another row meanwhile,
// and Enter then picks that one.
func (r *textRow) shown(ctx context.Context, d dispatcher, target dispatchTarget) {
	if r == nil {
		return
	}
	for deadline := time.Now().Add(d.keysSettle); ; {
		now, err := target.look(ctx)
		if err != nil {
			return // Enter's own answer says what is wrong
		}
		r.held, r.drawn = r.holds(now.screen), now.screen.Lines
		if r.held || !time.Now().Before(deadline) || d.wait(ctx, d.sightEvery) != nil {
			return
		}
	}
}

// still looks again after keys that only move the cursor inside the row: every row of the
// screen has to be what it was.
func (r *textRow) still(ctx context.Context, target dispatchTarget) {
	if r == nil || !r.held {
		return
	}
	now, err := target.look(ctx)
	r.held = err == nil && slices.Equal(now.screen.Lines, r.drawn)
}

// holds says whether the row with the terminal's cursor in it has exactly the text: from the
// row's mark and number down to the cursor, which is at the end of what was typed. A text
// longer than the window has its beginning out of sight, and then everything above the
// cursor is its end.
func (r *textRow) holds(screen activity.Screen) bool {
	if screen.CursorY < 0 || screen.CursorY >= len(screen.Lines) {
		return false
	}
	return r.standsOver(screen.Lines[:screen.CursorY+1], func(line string) (string, bool) {
		words, _, ok := r.numbered(line)
		return words, ok && strings.HasPrefix(strings.TrimLeft(line, " "), r.cursor)
	})
}

// numbered gives the words of a numbered row without its box, and whether the box is ticked.
func (r *textRow) numbered(line string) (words string, ticked, ok bool) {
	match := numberedRow.FindStringSubmatch(line)
	if match == nil {
		return "", false, false
	}
	words, ticked = strings.CutPrefix(match[1], "["+rowTick+"]")
	if !ticked {
		words = strings.TrimPrefix(words, "[ ]")
	}
	return strings.TrimLeft(words, " "), ticked, true
}

// in says whether a look after Enter shows that the text is the answer it was typed as.
func (r *textRow) in(now dispatchLook) bool {
	lines := now.screen.Lines
	return r != nil && r.held && (r.chosen(lines) || r.movedOn(lines) || r.listed(lines))
}

// chosen says whether the text is one of the question's answers and the cursor has left it
// for the row under it.
func (r *textRow) chosen(lines []string) bool {
	at := r.marked(lines)
	if at < 0 || strings.TrimSpace(lines[at]) == r.cursor {
		return false
	}
	if _, _, numbered := r.numbered(strings.TrimRight(lines[at], " ")); numbered {
		return false
	}
	return r.standsOver(lines[:at], func(line string) (string, bool) {
		words, ticked, ok := r.numbered(line)
		return words, ok && ticked
	})
}

// listed says whether the page that lists the answers has the text as the last of them. An
// answer to the last question leads there, and the cursor is on the first row under it.
func (r *textRow) listed(lines []string) bool {
	at := r.marked(lines)
	if at < 0 || !firstRow.MatchString(strings.TrimSpace(lines[at])) {
		return false
	}
	return r.standsOver(lines[:at], func(line string) (string, bool) {
		match := listedRow.FindStringSubmatch(line)
		if match == nil {
			return "", false
		}
		return match[1], true
	})
}

// marked is the last row with the cursor before it, -1 for none.
func (r *textRow) marked(lines []string) int {
	for at := len(lines) - 1; at >= 0; at-- {
		if strings.HasPrefix(strings.TrimLeft(lines[at], " "), r.cursor) {
			return at
		}
	}
	return -1
}

// standsOver says whether lines end with the text: from a row that first takes the words out
// of, or with its beginning out of sight above.
func (r *textRow) standsOver(lines []string, first func(line string) (words string, ok bool)) bool {
	var rows []string
	for y := len(lines) - 1; y >= 0; y-- {
		line := strings.TrimRight(lines[y], " ")
		if words, ok := first(line); ok {
			if whole, _ := activity.RowsShow(append([]string{words}, rows...), r.text); whole {
				return true
			}
		}
		rows = append([]string{line}, rows...)
	}
	_, end := activity.RowsShow(rows, r.text)
	return end
}

// movedOn says whether the question the text was typed into is answered and the one after it
// is in front. The last one has none after it (listed).
func (r *textRow) movedOn(lines []string) bool {
	was, is := headOf(r.asked), headOf(lines)
	if was.front == "" || is.front == "" || was.front == is.front {
		return false
	}
	from, to := r.place(was.front), r.place(is.front)
	if tab := newTick(was.tabs, is.tabs); tab >= 0 {
		return tab < len(is.tabs)-1 && (from < 0 || from == tab)
	}
	// A question answered before had its tick already, and a long question leaves no room
	// for the tabs: then the questions the CLI's hook named say which one comes next.
	if from < 0 || len(is.tabs) > 0 && (from >= len(is.tabs) || !is.tabs[from].ticked) {
		return false
	}
	return to == from+1
}

// newTick is the one tab that has a tick now and had none before, -1 when it is not one.
func newTick(was, is []dialogTab) int {
	if len(was) != len(is) {
		return -1
	}
	found := -1
	for i, tab := range is {
		if tab == was[i] {
			continue
		}
		if found >= 0 || tab.name != was[i].name || !tab.ticked {
			return -1
		}
		found = i
	}
	return found
}

// place is which question has the words front, -1 when none has, or more than one.
func (r *textRow) place(front string) int {
	found := -1
	for i, question := range r.questions {
		if squeezed(question.Text) != front {
			continue
		}
		if found >= 0 {
			return -1
		}
		found = i
	}
	return found
}

// squeezed is text without its white space: where a row of the dialog wraps says nothing.
func squeezed(text string) string { return strings.Join(strings.Fields(text), "") }

type dialogTab struct {
	name   string
	ticked bool
}

// dialogHead is what stands above the rows of a question dialog.
type dialogHead struct {
	// tabs are its questions' names; none when the row of tabs is out of sight.
	tabs []dialogTab
	// front is the question in front, squeezed; "" when it cannot be told.
	front string
}

func headOf(lines []string) dialogHead {
	head, top := dialogHead{}, 0
	for y := len(lines) - 1; y >= 0; y-- {
		if ruleRow.MatchString(strings.TrimRight(lines[y], " ")) {
			top = y + 1
			break
		}
		if !tabsRow.MatchString(lines[y]) {
			continue
		}
		var words []string
		for top = y; top < len(lines) && strings.TrimSpace(lines[top]) != ""; top++ {
			words = append(words, gaps.Split(strings.TrimSpace(lines[top]), -1)...)
		}
		head.tabs = tabsOf(words)
		break
	}
	var front strings.Builder
	for _, line := range lines[top:] {
		if numberedRow.MatchString(strings.TrimRight(line, " ")) {
			head.front = front.String()
			break
		}
		front.WriteString(squeezed(strings.TrimPrefix(strings.TrimLeft(line, " "), "│")))
	}
	return head
}

// tabsOf reads the names between Ask and Submit, each with a tick when it is answered.
func tabsOf(words []string) []dialogTab {
	if len(words) < 3 || words[0] != "Ask" || words[len(words)-1] != "Submit" {
		return nil
	}
	var tabs []dialogTab
	for _, word := range words[1 : len(words)-1] {
		name, ticked := strings.CutSuffix(word, rowTick)
		if name = strings.TrimSpace(name); name == "" {
			if len(tabs) == 0 {
				return nil
			}
			tabs[len(tabs)-1].ticked = true // the tick wrapped to the next row
			continue
		}
		tabs = append(tabs, dialogTab{name: name, ticked: ticked})
	}
	return tabs
}
