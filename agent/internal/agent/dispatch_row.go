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
//
// A dialog of one question with one answer closes with any answer, and what the CLI asks is
// another thing then whichever row Enter took. It prints the answer where the dialog was, and
// a text in the text row goes along with another row as its note:
//
//	⎿  · Which folder? → use the cache
//	⎿  · Which folder? → two · note: use the cache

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
	// headerRow names the one question of a dialog that has no row of tabs.
	headerRow = regexp.MustCompile(`^ {2}Ask · \S`)
	// answeredRow begins what the CLI prints of a dialog that was answered; the rows under it
	// that belong to it have the indent of answeredMore. The CLI writes a no-break space there.
	answeredRow = regexp.MustCompile(`^ *⎿[ \x{a0}]+·(.*)$`)
	rejectedRow = regexp.MustCompile(`^ *⎿[ \x{a0}]+Rejected Claude's plan:$`)
)

const answeredMore = "    "

// textRow is a text on its way into a row of a dialog.
type textRow struct {
	text, cursor string
	// asked is the screen before the text was typed, questions what the CLI asks there, and
	// before all of it as askSignature says it.
	asked     []string
	questions []protocol.MuxAskQuestion
	before    string
	// fresh is whether the row had no words of its own then: with some, what it says
	// afterwards proves nothing about the text to come.
	fresh bool
	// question is the one question with one answer that the text is for, squeezed, and answered
	// what the CLI had printed of answered dialogs before the text (answeredOf). "" for any
	// other dialog.
	question string
	answered []string
	// plan is whether the dialog asks to approve a plan.
	plan bool
	// feedback checks this plan's own tool result when its transcript is known.
	feedback func() (same, known bool)
	// askID is the ask's occurrence when the CLI's hooks reported it, "" when only the screen
	// did: then no hook will say how it was answered.
	askID string
	// held is whether the row under the cursor had exactly the text right before Enter, and
	// drawn the look that said so.
	held  bool
	drawn dispatchLook
	// open and gone are the codes for a text that did not go in: the dialog still asks, on
	// another row that somebody went to, or it has another answer.
	open, gone string
}

// textRow follows a text into the dialog asked. It is nil for a CLI whose dialogs the agent
// cannot read, and every method says no for nil.
func (d dispatcher) textRow(asked dispatchLook, text string) *textRow {
	profile, ok := d.profile(asked.profile())
	if !ok || profile.Answers == nil || profile.Answers.Cursor == "" {
		return nil
	}
	row := &textRow{text: text, cursor: profile.Answers.Cursor, asked: asked.screen.Lines, before: askSignature(asked), open: "KEYS_NO_EFFECT", gone: "KEYS_NO_EFFECT"}
	row.fresh = row.empty(asked.screen) && !row.holds(asked.screen)
	if ask := asked.activity.Ask; ask != nil {
		row.questions, row.plan = ask.Questions, ask.Kind == activity.AskPlan
		if d.observer != nil {
			row.askID = deref(ask.ID)
			if row.plan {
				row.feedback = d.observer.PlanFeedback(asked.key, row.askID, text)
			}
		}
		if len(ask.Questions) == 1 && (ask.Questions[0].Multi == nil || !*ask.Questions[0].Multi) {
			row.question = squeezed(ask.Questions[0].Text)
		}
	} else if head := headOf(row.asked); len(head.tabs) == 0 {
		row.question = head.front // the CLI's hooks did not say, and there is one question at most
	}
	row.answered = answeredOf(row.asked)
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
// the screen. Keys that only move the cursor inside the row leave every row of the screen as it
// was. It refuses Enter when somebody took the dialog elsewhere meanwhile: Enter would pick
// the row they went to, or answer what the CLI asks next.
//
// ⚠ A SCREEN THAT SAYS NEITHER GETS ITS ENTER, as before: a loaded host draws late, and the CLI
// takes the text and Enter in order. But nothing is called the text's doing then without a
// word of the CLI's own (in, closed).
func (r *textRow) shown(ctx context.Context, d dispatcher, target dispatchTarget) error {
	if r == nil {
		return nil
	}
	for deadline := time.Now().Add(d.keysSettle); ; {
		now, err := target.look(ctx)
		if err != nil {
			r.held = false
			return nil // Enter's own answer says what is wrong
		}
		r.held = r.fresh && r.holds(now.screen) || r.drawn.screen.Lines != nil && slices.Equal(now.screen.Lines, r.drawn.screen.Lines)
		if r.held {
			r.drawn = now
			return nil
		}
		if time.Now().Before(deadline) && d.wait(ctx, d.sightEvery) == nil {
			continue
		}
		switch {
		case askSignature(now) != r.before:
			return refuse(r.gone, "The question was answered, or another one came, before Enter; the text was typed and Enter was not pressed")
		case r.away(now.screen):
			return refuse(r.open, "Somebody went to another row of the question before Enter; the text is typed and Enter was not pressed")
		}
		return nil
	}
}

// enter presses Enter on the screen that showed the text in its row, and looks again when that
// one changed since. A screen that keeps changing gets its Enter after a few tries.
//
// ⚠ IN TMUX A FEW MILLISECONDS STAY OPEN between the last look at the screen and Enter, and a
// key the CLI has read and not drawn yet is in no look at all. closed looks at what the CLI
// says afterwards.
func (r *textRow) enter(ctx context.Context, d dispatcher, target dispatchTarget, seen dispatchLook) error {
	for try := 0; r != nil && r.held && try < queuedPressTries; try++ {
		guarded := seen
		guarded.screen, guarded.outputSeq = r.drawn.screen, r.drawn.outputSeq
		err := target.write(ctx, guarded, "\r", false, true)
		if err == nil {
			return nil
		}
		if code, _ := codeOf(err); code != "SEND_OUTPUT_CHANGED" {
			return err
		}
		if err := r.shown(ctx, d, target); err != nil {
			return err
		}
	}
	return target.write(ctx, seen, "\r", false, false)
}

// away says whether the cursor is on another row of the dialog than the one the text goes to.
// That row has the words it had before the text, and either it is not the row the cursor was
// on, or the text shows elsewhere: pasted over an option, it takes the cursor to its own row.
func (r *textRow) away(screen activity.Screen) bool {
	on, rows := r.unmarked(screen.Lines)
	was, before := r.unmarked(r.asked)
	return on != "" && was != "" && slices.Contains(before, on) && (on != was || !slices.Equal(rows, before))
}

// unmarked gives the rows of a screen without the cursor before one of them, and the row that
// has it, "" for none.
func (r *textRow) unmarked(lines []string) (on string, rows []string) {
	at := r.marked(lines)
	for y, line := range lines {
		line = strings.TrimSpace(line)
		if y == at {
			line = strings.TrimSpace(strings.TrimPrefix(line, r.cursor))
			on = line
		}
		rows = append(rows, line)
	}
	return on, rows
}

// closed judges a dialog that closed, or that asks another thing, after the text's Enter. The
// CLI may print the answer a moment after its hook, and an earlier one can come back into sight
// first, so only an answer that is the text ends the looks before keys have had their time to
// change the screen.
//
// ⚠ THE SCREEN OFTEN CANNOT SAY. A long answer has its beginning out of sight, and with it the row
// that Enter took. The result of the dialog's own tool call can confirm the answer even after
// it scrolls out of view. For a plan with a transcript, only that call says which text went
// in. A rejection on screen alone can belong to an earlier plan.
func (r *textRow) closed(ctx context.Context, d dispatcher, target dispatchTarget, now dispatchLook) (dispatchLook, error) {
	if r == nil || r.question == "" && !r.plan {
		return now, nil
	}
	another := false
	for closed := time.Now(); ; {
		if same, known := r.reported(d, now); known {
			if same {
				return now, nil
			}
			another = true
			break
		}
		var ours bool
		if ours, another = r.answer(now.screen.Lines); ours && r.feedback == nil {
			return now, nil
		}
		wait := d.keysSettle
		if r.askID != "" && !another {
			wait = max(wait, d.answerHookWait)
		}
		if time.Since(closed) >= wait || d.wait(ctx, d.sightEvery) != nil {
			break
		}
		next, err := target.look(ctx)
		if err != nil {
			break
		}
		now = next
	}
	if another {
		return now, refuse(r.gone, "Enter took another row than the one with the text: somebody went there right before")
	}
	if r.askID != "" && !r.plan || r.feedback != nil {
		return now, refuse(r.gone, "The question is answered, and nothing says whether the text is its answer")
	}
	if (r.plan || len(r.questions) > 0) && r.fresh && !r.held {
		return now, refuse(r.gone, "The question is answered, and nothing on the screen says that the text is its answer")
	}
	return now, nil
}

// reported checks the dialog's result in the hooks and, for a revision, in the transcript.
func (r *textRow) reported(d dispatcher, now dispatchLook) (same, known bool) {
	if r.askID == "" {
		return false, false
	}
	same, known = d.observer.AskAnswered(now.key, nil, r.askID, r.text)
	if known || r.feedback == nil {
		return same, known
	}
	return r.feedback()
}

// answer says whether the CLI printed since the text was typed that the question has the text
// as its answer, or the one of another row.
func (r *textRow) answer(rows []string) (ours, another bool) {
	if r.plan {
		return r.planned(rows)
	}
	all := answeredOf(rows)
	if n, had := len(all), len(r.answered); n == 0 || n <= had && slices.Equal(all, r.answered[had-n:]) {
		return false, false // those from before
	}
	given, ok := strings.CutPrefix(all[len(all)-1], r.question+"→")
	if !ok {
		return false, false
	}
	text := squeezed(r.text)
	if given == text {
		return true, false
	}
	if strings.HasSuffix(given, "·note:"+text) {
		return false, true
	}
	for _, question := range r.questions {
		for _, option := range question.Options {
			another = another || given == squeezed(option.Label)
		}
	}
	return false, another
}

// planned is answer for a plan. The text sends it back, which the CLI prints under the plan's
// tool. Its other rows approve it, and the text then goes in as a prompt of its own: the last
// one above the input box, with no plan sent back under it.
func (r *textRow) planned(rows []string) (ours, another bool) {
	prompt, open := "", false
	for _, row := range rows {
		words, begins := strings.CutPrefix(row, r.cursor+" ")
		switch {
		case rejectedRow.MatchString(row):
			ours, prompt, open = true, "", false
		case begins && strings.TrimSpace(words) != "":
			ours, prompt, open = false, squeezed(words), true
		case open && strings.HasPrefix(row, "  ") && strings.TrimSpace(row) != "":
			prompt += squeezed(row)
		default:
			open = open && strings.TrimSpace(row) == ""
		}
	}
	return ours, prompt != "" && prompt == squeezed(r.text)
}

// answeredOf is what the CLI printed of each answered dialog in rows, squeezed, top to bottom.
func answeredOf(rows []string) (all []string) {
	open := false
	for _, row := range rows {
		if match := answeredRow.FindStringSubmatch(row); match != nil {
			all, open = append(all, squeezed(match[1])), true
			continue
		}
		if open = open && (strings.HasPrefix(row, answeredMore) || strings.TrimSpace(row) == ""); open {
			all[len(all)-1] += squeezed(row)
		}
	}
	return all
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
		if headerRow.MatchString(line) {
			continue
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
