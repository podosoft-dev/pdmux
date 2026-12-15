package activity

import (
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// AnswerHold is how long keys typed through a pdmux viewer wait for the
// agent's next look before they count as a person's typing, and how long after
// an answer the next key is still held for one.
const AnswerHold = 2 * time.Second

// FreshLook is how long after the look before a key ENDED the key may come
// for it to be an answer to the question that look found open; while a look
// at the session is running, the one before it is fresh too. A heartbeat's
// look is up to 5 s old, and the question may have been answered elsewhere
// since, so the agent looks every second, counted from each look's begin,
// while a question is open in a session a run holds. Ages count from a look's
// end and not its begin so that a slow host (a look that takes 3 s) keeps its
// answers: the look after a key still has to begin after it.
const FreshLook = 1500 * time.Millisecond

// LookLimit is how long a look may run and still count as running: a look
// stuck for longer neither keeps the look before it fresh nor holds keys.
const LookLimit = 6 * time.Second

// A person who answers the question the CLI in a session asks (a permission
// prompt, a choice) has not taken the session over: a run that holds it goes
// on. Only the agent can tell, when it passes the key on, because only it sees
// the screen. An answer is a key that the look BEFORE it (FreshLook at most)
// found the CLI's own question open for AND that the look AFTER it does not
// contradict; humanAnswerAt then moves, not humanInputAt.
//
// ⚠ IN DOUBT IT IS TYPING. A run that stops for nothing is better than a run
// that types over a person. So every key that may be an answer is held,
// undecided, until a look that began after it (LookedAt). The keys are an
// answer when that look shows the question still open, a next one, a running
// turn or an idle CLI with an EMPTY input box; they are typing, at the first
// held key, when it shows text in the input box, an unknown program or a
// screen that could not be read, when a person's prompt was submitted since
// (the hooks say so; a message queued behind a running turn is reported when
// the CLI takes it), or when no look came within AnswerHold. Keys after an
// answer (a last Enter out of habit, the sentence and Enter of a "no, and say
// what to do" row) are held the same way for AnswerHold.
//
// A frame with more than one key in it (a paste, a prompt and its Enter, a
// word an input method sends at once) is typing, unless the look before it
// found the cursor in a text field of the dialog itself (Look.Field). Esc
// alone, Ctrl+C and Ctrl+D are a person stopping the CLI and are typing always.
type answerBook struct {
	asking     bool      // the last look found the CLI's own question open
	field      bool      // and the cursor in a text field of that dialog
	seenAt     time.Time // when that look ended: its verdict was known
	looking    time.Time // a look at this session alone began then and runs; zero for none
	answeredAt int64     // ms, the latest key a look confirmed as an answer
	held       []int64   // ms, keys waiting for a look, oldest first
	due        int64     // ms: a look that judges the held keys must begin by then
	window     int64     // ms: keys until then are held too (AnswerHold after the latest answer)
	turned     bool      // held keys became typing since TakeTurned
}

// Look is what one look at a tmux session found, for the keys held there.
type Look struct {
	// Open: the CLI's own question is open (the session is `waiting`).
	Open bool
	// Field: the question is open and the cursor is in a text field of the
	// dialog itself, where a sentence is an answer.
	Field bool
	// Settled: the CLI is recognised, no question is open and its input box
	// is empty: a running turn or an idle CLI with nothing typed in it.
	Settled bool
	// PromptAt is a person's last submitted prompt as the hooks report it,
	// Unix seconds; 0 for none.
	PromptAt int64
}

// stopKeys are keys a person stops the CLI with: Esc alone, Ctrl+C, Ctrl+D.
func stopKeys(data string) bool {
	return data == "\x1b" || strings.HasPrefix(data, "\x1b\x1b") || strings.ContainsAny(data, "\x03\x04")
}

// moveKeys only move a dialog's cursor: the arrow keys, in either cursor mode.
func moveKeys(data string) bool {
	if data == "" {
		return false
	}
	for rest := data; rest != ""; rest = rest[3:] {
		if len(rest) < 3 || rest[0] != '\x1b' || (rest[1] != '[' && rest[1] != 'O') || !strings.ContainsRune("ABCD", rune(rest[2])) {
			return false
		}
	}
	return true
}

// oneKey: the frame is one key of a dialog: a character, Enter, Tab,
// Backspace, or arrow keys alone.
func oneKey(data string) bool {
	if moveKeys(data) {
		return true
	}
	r, size := utf8.DecodeRuneInString(data)
	return size == len(data) && r != utf8.RuneError && (r == '\r' || r == '\t' || r == 0x7f || unicode.IsPrint(r))
}

// ViewerKeys judges keys a person typed into tmux session `id` through a pdmux
// viewer (session.Typing already said they are typing). typing reports whether
// they are a person's typing in today's sense; when it is false they are held
// until a look settles them (LookedAt), and look asks for one soon.
func (o *Observer) ViewerKeys(id, data string, at time.Time) (typing, look bool) {
	ms := at.UnixMilli()
	o.mu.Lock()
	defer o.mu.Unlock()
	book := o.answers[id]
	if book == nil {
		if o.answers == nil {
			o.answers = map[string]*answerBook{}
		}
		book = &answerBook{}
		o.answers[id] = book
	}
	running := o.running(book, at)
	if len(book.held) > 0 && ms > book.due && !running {
		// No look came in time: what was held is typing.
		o.typedHeld(id, book)
	}
	age := at.Sub(book.seenAt)
	fresh := book.asking && (age <= FreshLook || running && age <= FreshLook+LookLimit)
	switch {
	case stopKeys(data), !oneKey(data) && !(fresh && book.field):
		o.typedHeld(id, book)
		return true, false
	case len(book.held) > 0, fresh, ms <= book.window:
		if len(book.held) == 0 {
			book.due = ms + AnswerHold.Milliseconds()
		}
		book.held = append(book.held, ms)
		return false, true
	}
	return true, false
}

// typedHeld turns the held keys of book into typing at the first of them, and
// forgets the question and the answer's window: in doubt, what follows is
// typing until a look finds a question again. The caller holds o.mu.
func (o *Observer) typedHeld(id string, book *answerBook) {
	if len(book.held) > 0 {
		o.typed[id] = max(o.typed[id], book.held[0])
		book.turned = true
	}
	book.held, book.asking, book.field, book.window, book.due = nil, false, false, 0, 0
}

// running reports whether a look that covers book began by at and still runs,
// LookLimit at most. The caller holds o.mu.
func (o *Observer) running(book *answerBook, at time.Time) bool {
	for _, began := range []time.Time{o.lookingAll, book.looking} {
		if !began.IsZero() && !began.After(at) && at.Sub(began) <= LookLimit {
			return true
		}
	}
	return false
}

// LookBegins tells that a look at tmux sessions ids began at began; with no
// ids, a look at every session. Until LookEnds the look before it stays fresh
// and keys held there wait for it (ViewerKeys).
func (o *Observer) LookBegins(began time.Time, ids ...string) {
	if o == nil {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if len(ids) == 0 {
		o.lookingAll = began
	}
	for _, id := range ids {
		if book := o.answers[id]; book != nil {
			book.looking = began
		}
	}
}

// LookEnds tells that the look LookBegins named ended.
func (o *Observer) LookEnds(began time.Time, ids ...string) {
	if o == nil {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if len(ids) == 0 && o.lookingAll.Equal(began) {
		o.lookingAll = time.Time{}
	}
	for _, id := range ids {
		if book := o.answers[id]; book != nil && book.looking.Equal(began) {
			book.looking = time.Time{}
		}
	}
}

// LookedAt tells what the agent's look at tmux session `id` found; began is
// when the look began, before the panes were listed (a screen read earlier
// and reused stands for that moment). It settles the keys held before began,
// keeps those that came during the look, and reports the time (ms) they
// became typing at, 0 when they did not. The look ended now (the observer's
// clock): a look that judges the keys kept cannot begin before it.
func (o *Observer) LookedAt(id string, look Look, began time.Time) int64 {
	o.mu.Lock()
	defer o.mu.Unlock()
	seen := o.now()
	if seen.Before(began) {
		seen = began
	}
	book := o.answers[id]
	if book == nil {
		if !look.Open {
			return 0
		}
		if o.answers == nil {
			o.answers = map[string]*answerBook{}
		}
		book = &answerBook{}
		o.answers[id] = book
	}
	var typedAt int64
	before := 0
	for before < len(book.held) && book.held[before] < began.UnixMilli() {
		before++
	}
	if before > 0 {
		inTime := began.UnixMilli() <= book.due
		prompted := look.PromptAt > 0 && look.PromptAt >= book.held[0]/1000
		if inTime && !prompted && (look.Open || look.Settled) {
			last := book.held[before-1]
			book.answeredAt = max(book.answeredAt, last)
			book.window = last + AnswerHold.Milliseconds()
			book.held = append([]int64(nil), book.held[before:]...)
		} else {
			typedAt = book.held[0]
			o.typedHeld(id, book)
		}
	}
	if typedAt == 0 {
		book.asking, book.field, book.seenAt = look.Open, look.Open && look.Field, seen
		if len(book.held) > 0 {
			book.due = max(book.due, seen.UnixMilli()+AnswerHold.Milliseconds())
		}
	}
	return typedAt
}

// Holding reports whether keys wait for a look in one of tmux sessions ids.
func (o *Observer) Holding(ids ...string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, id := range ids {
		if book := o.answers[id]; book != nil && len(book.held) > 0 {
			return true
		}
	}
	return false
}

// Asking reports whether the last look at one of tmux sessions ids found the
// CLI's own question open.
func (o *Observer) Asking(ids ...string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, id := range ids {
		if book := o.answers[id]; book != nil && book.asking {
			return true
		}
	}
	return false
}

// TakeTurned names the sessions whose held keys became typing since the last
// call.
func (o *Observer) TakeTurned() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	var ids []string
	for id, book := range o.answers {
		if book.turned {
			book.turned = false
			ids = append(ids, id)
		}
	}
	return ids
}

// InputBox tells what the last look at pane `key` found in the CLI's input
// box: text typed in it (or no way to tell), and whether a screen was read.
func (o *Observer) InputBox(key string) (text, read bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	memory := o.memory[key]
	if memory == nil {
		return false, false
	}
	// A profile with no rule for its input box cannot tell an empty one: text.
	return memory.verdict.Drafted || !memory.verdict.Boxed, memory.verdict.Read
}

// TmuxAnsweredAt is when a person last answered the CLI's own question in tmux
// session `id` through a pdmux viewer, Unix milliseconds; 0 when nobody has.
func (o *Observer) TmuxAnsweredAt(id string) int64 {
	o.mu.Lock()
	defer o.mu.Unlock()
	if book := o.answers[id]; book != nil {
		return book.answeredAt
	}
	return 0
}

// KeepTmuxAnswers forgets the answers of every tmux session not in live.
func (o *Observer) KeepTmuxAnswers(live map[string]bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for id := range o.answers {
		if !live[id] {
			delete(o.answers, id)
		}
	}
}
