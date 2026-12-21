package agent

import (
	"context"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// answerLead goes before the words of a refusal, so the words never reach the
// input box on their own.
//
// ⚠ A FIRST `!` IN CLAUDE CODE'S INPUT BOX IS SHELL MODE: the line runs as a
// command with no permission question (measured with Claude Code 2.1.347). A
// refusal's words come from a judge that read text the work folder chose, so
// they never start the line.
const answerLead = "Refused by the workflow: "

// refusedNoWords is the code of a refusal whose Escape went in and whose words
// could not follow: the server records it as refused.
const refusedNoWords = "REFUSED_NO_WORDS"

// answerWordsMax bounds the words an answer types, in code points.
const answerWordsMax = 1000

// dialogRow is one numbered row of a dialog: its number and its words.
type dialogRow struct {
	number int
	label  string
}

// dialogRows are the rows of the dialog at the bottom of the screen, top to
// bottom, and the index of the one the cursor is on.
type dialogRows struct {
	rows   []dialogRow
	cursor int
	// top is the screen line of row 1.
	top int
}

var optionRowPattern = regexp.MustCompile(`^([1-9])\.\s+(.*\S)\s*$`)

// readRows finds the dialog's numbered rows at the bottom of the screen: from
// the last row up, past at most a few footer rows, the rows numbered 9 down to
// 1 in one column, with deeper indented rows (an option's description) between
// them. It reads nothing else as a dialog: the numbers must run 1..n, at least
// two, and exactly one row has the cursor.
func readRows(lines []string, cursor string) (dialogRows, bool) {
	found := dialogRows{cursor: -1}
	column, footer := -1, 0
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimRight(lines[i], " ")
		body := strings.TrimLeft(line, " ")
		if body == "" {
			continue
		}
		indent := utf8.RuneCountInString(line) - utf8.RuneCountInString(body)
		marked := strings.HasPrefix(body, cursor)
		if marked {
			rest := strings.TrimLeft(strings.TrimPrefix(body, cursor), " ")
			indent += utf8.RuneCountInString(body) - utf8.RuneCountInString(rest)
			body = rest
		}
		match := optionRowPattern.FindStringSubmatch(body)
		if match != nil && (column < 0 || indent == column) {
			number, _ := strconv.Atoi(match[1])
			if len(found.rows) > 0 && number != found.rows[0].number-1 {
				return dialogRows{}, false
			}
			column = indent
			found.rows = append([]dialogRow{{number: number, label: match[2]}}, found.rows...)
			if marked {
				if found.cursor >= 0 {
					return dialogRows{}, false
				}
				found.cursor = number
			}
			if number == 1 {
				found.top = i
				break
			}
			continue
		}
		if column < 0 {
			if footer++; footer > 3 {
				return dialogRows{}, false
			}
			continue
		}
		if indent <= column || marked {
			return dialogRows{}, false
		}
	}
	if len(found.rows) < 2 || found.rows[0].number != 1 || found.cursor < 1 {
		return dialogRows{}, false
	}
	found.cursor-- // an index from here on
	return found, true
}

// rowOf is the index of the one row whose words are one of words, compared
// whole; -1 when none or more than one is.
func (r dialogRows) rowOf(words []string) int {
	at := -1
	for i, row := range r.rows {
		for _, word := range words {
			if row.label == word {
				if at >= 0 {
					return -1
				}
				at = i
			}
		}
	}
	return at
}

// rowShowing is the index of the one row that shows label as far as the row
// shows it (a row cut with "…" matches a label that starts with what it
// shows); -1 when none or more than one does.
func (r dialogRows) rowShowing(label string) int {
	at := -1
	for i, row := range r.rows {
		shown := row.label
		same := shown == label
		if cut, ok := strings.CutSuffix(shown, "…"); ok && cut != "" {
			same = same || strings.HasPrefix(label, cut)
		}
		if same {
			if at >= 0 {
				return -1
			}
			at = i
		}
	}
	return at
}

// answerWords makes an answer's words one line: line breaks and tabs become
// spaces, other control characters go, and the rest is cut on code points.
func answerWords(text string) string {
	var out strings.Builder
	for _, r := range text {
		switch {
		case r == '\n' || r == '\r' || r == '\t':
			out.WriteRune(' ')
		case unicode.IsControl(r) || r == utf8.RuneError || r == ' ' || r == ' ':
		default:
			out.WriteRune(r)
		}
	}
	words := strings.Join(strings.Fields(out.String()), " ")
	if utf8.RuneCountInString(words) > answerWordsMax {
		words = string([]rune(words)[:answerWordsMax])
	}
	return words
}

func (d dispatcher) answersOf(profile string) *protocol.AiProfileAnswers {
	for _, candidate := range d.profiles {
		if candidate.ID == profile {
			return candidate.Answers
		}
	}
	return nil
}

func typingShown(look dispatchLook, answers *protocol.AiProfileAnswers) bool {
	for _, line := range look.screen.Lines {
		for _, word := range answers.Typing {
			if strings.Contains(line, word) {
				return true
			}
		}
	}
	return false
}

// answerTarget is the row an answer presses and whether a field opens there.
type answerTarget struct {
	row   int
	key   string
	field bool
}

// answerRow decides, from the rows on the screen alone, which row an answer
// presses; a refusal says why nothing is pressed.
func answerRow(answer protocol.DispatchAnswer, ask *protocol.MuxAsk, rows dialogRows, answers *protocol.AiProfileAnswers) (answerTarget, error) {
	unknown := refuse("ANSWER_UNKNOWN", "The agent does not recognise the dialog's rows; a person answers")
	pick := func(at int, field bool) (answerTarget, error) {
		if at < 0 {
			return answerTarget{}, unknown
		}
		return answerTarget{row: at, key: strconv.Itoa(rows.rows[at].number), field: field}, nil
	}
	switch answer.Act {
	case "allow", "refuse":
		if ask.Kind != activity.AskPermission || rows.rowOf(answers.Allow) != 0 {
			return answerTarget{}, unknown
		}
		if answer.Act == "allow" {
			if ask.Mode != nil && *ask.Mode == "auto" {
				return answerTarget{}, refuse("ANSWER_AUTO", "In auto mode a permission the CLI still asks for is a person's")
			}
			return pick(0, false)
		}
		return answerTarget{row: 0, key: "escape"}, nil
	case "choose", "own":
		if ask.Kind != activity.AskQuestion || len(ask.Questions) != 1 {
			return answerTarget{}, unknown
		}
		free := rows.rowOf(answers.FreeText)
		if answer.Act == "own" {
			return pick(free, true)
		}
		label := deref(answer.Label)
		at := rows.rowShowing(label)
		if label == "" || at == free {
			return answerTarget{}, unknown
		}
		return pick(at, false)
	case "approve", "revise":
		if ask.Kind != activity.AskPlan {
			return answerTarget{}, unknown
		}
		kinds := map[string][]string{"manual": answers.PlanManual, "auto": answers.PlanAuto, "acceptEdits": answers.PlanAcceptEdits, "bypass": answers.PlanBypass}
		for _, row := range rows.rows {
			known := false
			for _, words := range append([][]string{answers.PlanRevise}, kinds["manual"], kinds["auto"], kinds["acceptEdits"], kinds["bypass"]) {
				for _, word := range words {
					known = known || row.label == word
				}
			}
			if !known {
				return answerTarget{}, unknown
			}
		}
		if answer.Act == "revise" {
			return pick(rows.rowOf(answers.PlanRevise), true)
		}
		words, ok := kinds[deref(answer.Approve)]
		if !ok || len(words) == 0 {
			return answerTarget{}, unknown
		}
		return pick(rows.rowOf(words), false)
	}
	return answerTarget{}, refuse("ANSWER_BAD", "The agent does not know the answer %q", answer.Act)
}

// answer presses an answer it worked out from the screen: it looks before each
// key, finds the row by its words, and presses nothing it did not recognise.
//
// ⚠ ONLY FROM THE FIRST ROW. In Claude Code 2.1.347 a permission's second row
// is an edit field (the rule "don't ask again" saves): with the cursor there,
// a digit is typed into the rule and the next Enter saves it. So nothing is
// pressed unless the cursor is on row 1, and no Enter ever decides a permission.
func (d dispatcher) answer(ctx context.Context, target dispatchTarget, command protocol.AgentDispatch) (dispatchLook, error) {
	entered := &enteredTarget{dispatchTarget: target}
	seen, err := d.answerInto(ctx, entered, command)
	return seen, entered.half(err, "ASK_CHANGED", "ANSWER_STILL_OPEN")
}

func (d dispatcher) answerInto(ctx context.Context, target dispatchTarget, command protocol.AgentDispatch) (dispatchLook, error) {
	want := deref(command.AskID)
	answer := *command.Answer
	if want == "" || len(command.Keys) > 0 || command.Text != "" && answer.Act != "refuse" && answer.Act != "own" && answer.Act != "revise" {
		return dispatchLook{}, refuse("ANSWER_BAD", "An answer names the ask it is for, presses no keys of its own, and carries words only where it types them")
	}
	words := answerWords(command.Text)
	needsWords := answer.Act == "refuse" || answer.Act == "own" || answer.Act == "revise"
	if needsWords && words == "" {
		return dispatchLook{}, refuse("ANSWER_NO_WORDS", "This answer types words, and it has none")
	}
	program := deref(command.Program)
	seen, err := target.look(ctx)
	if err != nil {
		return seen, err
	}
	answers := d.answersOf(seen.profile())
	open := func(look dispatchLook) (dialogRows, error) {
		if err := aiInFront(look, program, "NOT_WAITING"); err != nil {
			return dialogRows{}, err
		}
		if look.state() != activity.StateWaiting {
			return dialogRows{}, refuse("NOT_WAITING", "The session is %s; an answer goes only to an AI CLI that is asking something", look.state())
		}
		if err := askStill(look, want); err != nil {
			return dialogRows{}, err
		}
		if answers == nil {
			return dialogRows{}, refuse("ANSWER_UNKNOWN", "The agent does not know this CLI's dialogs; a person answers")
		}
		if typingShown(look, answers) {
			return dialogRows{}, refuse("PERSON_TYPING", "A person's text is in the CLI's input box; nothing is pressed")
		}
		rows, ok := readRows(look.screen.Lines, answers.Cursor)
		if !ok {
			return dialogRows{}, refuse("ANSWER_UNKNOWN", "The agent does not recognise the dialog on the screen; a person answers")
		}
		return rows, nil
	}
	rows, err := open(seen)
	if err != nil {
		return seen, err
	}
	if rows.cursor != 0 {
		return seen, refuse("ANSWER_CURSOR", "The dialog's cursor is not on its first row; somebody moved it, so a person answers")
	}
	aim, err := answerRow(answer, seen.activity.Ask, rows, answers)
	if err != nil {
		return seen, err
	}
	// The dialog on the screen must be the ask that was judged: the record's
	// id alone does not say so (two queued dialogs, answer_subject.go).
	ask := seen.activity.Ask
	folder := ""
	if ask.Kind == activity.AskPermission && fileTools[deref(ask.Tool)] != nil {
		folder = answerFolder(ctx, seen.aiPID)
	}
	if err := dialogIsAsk(seen.screen.Lines, rows, ask, folder); err != nil {
		// ⚠ A REFUSAL, NEVER AN ALLOW, ON A DIALOG THAT SHOWS ONLY A PART (cutDialog).
		if code, _ := codeOf(err); code != "ANSWER_PARTIAL" || answer.Act != "refuse" {
			return seen, err
		}
	}
	// ⚠ ONE KEY ON A QUEUED DIALOG, AND ONLY ON THE ONE JUDGED. The next dialog
	// opens as soon as this one is answered, so no key may follow the one that
	// answers unless a look shows where it lands, and a dialog that closed by
	// itself after the look must not take the key: pressQueued. A refusal is
	// one key too: its words follow only once a look shows the input box
	// (answerRefused; measured in answer_queued.go).
	queued := queuedDialog(seen.screen.Lines, rows)
	if queued && answer.Act != "allow" && answer.Act != "refuse" {
		return seen, refuse("ANSWER_QUEUED", "More questions of the CLI wait behind this one, and this answer takes more than one key; a person answers")
	}
	if answer.Act == "allow" && fileTools[deref(ask.Tool)] != nil {
		// The judge saw the path and never the content.
		if err := writableForAI(folder, ask.Text); err != nil {
			if deref(answer.ResultFile) == "" {
				return seen, err
			}
			// pdmux's own result file, written with Write (never Edit): ownResultFile.
			if deref(ask.Tool) != "Write" {
				return seen, refuse("ANSWER_PATH", "The AI may allow the result file pdmux named for this step only to the Write tool; a person answers")
			}
			if err := ownResultFile(*answer.ResultFile, ask.Text); err != nil {
				return seen, err
			}
		}
	}
	d.marked(seen, seen.profile())
	if queued {
		// The same dialog, still the record's ask, the cursor on row 1, nothing else open.
		same := func(look dispatchLook) error {
			now, err := open(look)
			if err != nil {
				return err
			}
			if now.cursor != 0 || !queuedDialog(look.screen.Lines, now) {
				return refuse("ANSWER_SUBJECT", "The dialog on the screen changed before the answer went in; a person answers")
			}
			return dialogIsAsk(look.screen.Lines, now, look.activity.Ask, folder)
		}
		if seen, err = d.pressQueued(ctx, target, seen, aim.key, same); err != nil {
			return seen, err
		}
	} else if err := target.press(ctx, seen, aim.key); err != nil {
		return seen, err
	}
	before := askSignature(seen)
	if d.observer != nil && seen.key != "" {
		d.observer.NoteKeys(seen.key)
	}
	var row *textRow
	switch {
	case answer.Act == "refuse":
		refused, _ := dialogShown(seen.screen.Lines, answers.Cursor)
		return d.answerRefused(ctx, target, seen, words, func(look dispatchLook) bool {
			shown, ok := dialogShown(look.screen.Lines, answers.Cursor)
			return ok && shown != refused
		})
	case aim.field:
		// The row's field must be open, the cursor on it, the same ask still open.
		ready := func(look dispatchLook) error {
			now, err := open(look)
			if err != nil {
				return err
			}
			if now.cursor != aim.row || len(now.rows) != len(rows.rows) {
				return refuse("ANSWER_FIELD", "The row did not open its field; the words were not typed")
			}
			return nil
		}
		if seen, err = d.settleOn(ctx, target, ready); err != nil {
			return seen, err
		}
		if row = d.textRow(seen, words); row != nil {
			row.open, row.gone = "ANSWER_STILL_OPEN", "ASK_CHANGED"
		}
		if seen, err = d.paste(ctx, target, seen, words, lookFor(target, ready)); err != nil {
			return seen, err
		}
		if err := d.enterRow(ctx, target, seen, words, row); err != nil {
			return seen, err
		}
		before = askSignature(seen)
	}
	for {
		now, err := d.lookAgain(ctx, target)
		if outOfTime(err) {
			return seen, refuse("ANSWER_STILL_OPEN", "The agent could not confirm the answer before the deadline")
		}
		if err != nil {
			return now, err
		}
		seen = now
		if askSignature(now) != before {
			return row.closed(ctx, d, target, now)
		}
	}
}

// queuedPressTries bounds how often a queued dialog's key is tried again after
// the screen moved under it.
const queuedPressTries = 5

// pressQueued presses key on a dialog with others queued behind it, guarded
// on the screen it was judged on: the CLI's output since that look refuses the
// key (SEND_OUTPUT_CHANGED), and then it looks again and presses only while
// same accepts the new look. It returns the look the key was pressed on.
//
// ⚠ THE GUARD, NOT A LOOK BEFORE THE KEY. A first dialog that closes by itself
// between the look and the key leaves the next one in its place, and a digit
// would answer it unjudged. The session engine checks the output count right
// before the bytes go in; tmux compares the screen again right before its key.
func (d dispatcher) pressQueued(ctx context.Context, target dispatchTarget, seen dispatchLook, key string, same func(dispatchLook) error) (dispatchLook, error) {
	for try := 1; ; try++ {
		guarded := seen
		guarded.guardOutput = true
		err := target.press(ctx, guarded, key)
		if err == nil {
			return seen, nil
		}
		if code, _ := codeOf(err); code != "SEND_OUTPUT_CHANGED" || try >= queuedPressTries {
			return seen, err
		}
		if err := d.wait(ctx, d.keyGap); err != nil {
			return seen, err
		}
		now, err := target.look(ctx)
		if err != nil {
			return now, err
		}
		if err := same(now); err != nil {
			return now, err
		}
		seen = now
	}
}

// settleOn looks for keysSettle after a key for a look that ready accepts.
func (d dispatcher) settleOn(ctx context.Context, target dispatchTarget, ready func(dispatchLook) error) (dispatchLook, error) {
	deadline := time.Now().Add(d.keysSettle)
	var last error
	for {
		if err := d.wait(ctx, d.keyGap); err != nil {
			return dispatchLook{}, err
		}
		now, err := target.look(ctx)
		if err != nil {
			return now, err
		}
		if last = ready(now); last == nil {
			return now, nil
		}
		if !time.Now().Before(deadline) {
			return now, last
		}
	}
}

// answerRefused follows the Escape of a refusal: once the CLI is idle with an
// empty input box, the words go as one prompt behind answerLead. A person's
// text in the box, or another dialog on the screen (another), and the words
// are not sent and nothing more is pressed.
func (d dispatcher) answerRefused(ctx context.Context, target dispatchTarget, seen dispatchLook, words string, another func(dispatchLook) bool) (dispatchLook, error) {
	// ⚠ THE ESCAPE WENT IN: from here every failure is a refusal whose words
	// did not follow (REFUSED_NO_WORDS), never "nothing was pressed".
	for {
		if err := d.wait(ctx, d.pollEvery); err != nil {
			return seen, refuse(refusedNoWords, "The refusal went in; the CLI did not come back to an empty input box, so its words were not sent")
		}
		now, err := target.look(ctx)
		if err != nil {
			return now, refuse(refusedNoWords, "The refusal went in; its words were not sent: %s", err.Error())
		}
		seen = now
		if another(now) {
			return now, refuse(refusedNoWords, "The refusal went in; the CLI asks another question now, so its words were not sent and nothing more was pressed")
		}
		switch {
		case now.state() == activity.StateIdle:
			sent, err := d.send(ctx, target, answerLead+words, true)
			if err != nil {
				return sent, refuse(refusedNoWords, "The refusal went in; its words were not sent: %s", err.Error())
			}
			return sent, nil
		case d.draftShown(now):
			return now, refuse(refusedNoWords, "The refusal went in; a person's text is in the CLI's input box, so its words were not sent")
		}
	}
}
