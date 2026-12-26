package agent

import (
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

// Whether the conversation on the screen of Codex or opencode is still the one its hooks named.
//
// ⚠ THESE TWO SAY NOTHING OF `/new` UNTIL ITS FIRST PROMPT (measured with 0.180.0 and 1.19.6):
// until then the record names the conversation the terminal has left, and a text given to that
// one runs there with nobody to see it. So the way in is CLOSED UNLESS PROVEN OPEN: a key that
// may leave the conversation closes it until an event that names one, and chat types as before.
// So does everything that may have been such a key: what was typed before this agent started, or
// by another program. A key that only writes or moves in the input box leaves it open, or a
// half-written draft would close it.
//
// In tmux it is open unless such a key was SEEN (inlet_tmux.go, tmuxOpenUnseen).
//
// Pressed one by one in both programs, on an empty box, in a draft and in the `/` menu
// (2026-12-26): every printable character, Up, Down, Backspace and Delete write, move or recall
// a prompt; nothing acts before Enter or Tab. ⚠ IN CODEX LEFT ON AN EMPTY BOX OPENS THE LIST OF
// CONVERSATIONS, AND RIGHT THERE SHOWS THE CHOSEN ONE: both close for it.
//
// ⚠ A CLICK CLOSES FOR EVERY CLI BUT CODEX IN TMUX. Codex 0.180.0 never turns mouse reporting
// on, and a click changed nothing in its box, its picker or its menu: there, input that is only
// mouse reports says nothing. A native terminal sends such reports only when a program asked for
// them, so a click there means a Codex that uses the mouse, and it closes. A mouse report mixed
// with keys closes for the keys.

// inletChord is how long the key after a control key counts as part of it: opencode's `ctrl+x n`
// is a new conversation, and opencode waits 2 s for the second key.
const inletChord = 3 * time.Second

// inletTouch is what was typed in one session. Times are Unix milliseconds.
type inletTouch struct {
	// key is the terminal of the CLI that was last seen there.
	key string
	// closed is the last key that may have left the conversation, and sideways the last Left or
	// Right. control is the last control key, for inletChord.
	closed, sideways, control int64
	// clicked is the last press of the mouse that came by itself. Whether it closes depends on
	// the CLI it is judged for, which is not always the one last seen (untouched).
	clicked int64
	// wordsFrom and wordsTo are between when a tmux command last typed words or an Enter there: it
	// ran at some time between two looks. They close the way in as an Enter does.
	wordsFrom, wordsTo int64
	// used is when a pdmux viewer last sent anything to a tmux session, or was opened on it.
	used int64
	// count is how many inputs of a person this agent passed to a native session's engine, and
	// offset how many more the engine has counted: it grows by what came from elsewhere.
	count, offset int64
	looked        bool
}

// inletHarmless are the sequences that stay in the input box: the marks around a paste, Up, Down
// and Delete, and a wheel, a movement or a release of the mouse.
var (
	inletHarmless = regexp.MustCompile(`\x1b\[20[01]~|\x1b[\[O][AB]|\x1b\[3~`)
	inletSideways = regexp.MustCompile(`\x1b[\[O][CD]`)
	inletMouse    = regexp.MustCompile(`\x1b\[<([0-9]+);[0-9]+;[0-9]+([Mm])`)
)

// inletKey is what a viewer's input may do.
type inletKey struct {
	// closes: it may leave the conversation (an Enter or a line end, a control or function key,
	// any other escape sequence, a press of the mouse). answers: a dialog that is open takes it.
	closes, answers bool
	// mouse: the input is nothing but mouse reports.
	mouse bool
	// sideways: a Left or Right. control: the next key may belong to it.
	sideways, control bool
}

func inletKeys(data, source string) (key inletKey) {
	if source == "wheel" {
		return key
	}
	press := func(button int, down bool) {
		key.closes = key.closes || down && button&(32|64) == 0
	}
	if old, ok := strings.CutPrefix(data, "\x1b[M"); ok && len([]rune(old)) == 3 {
		// The older encoding: a button of 3 is a release.
		button := int([]rune(old)[0]) - 32
		press(button, button&3 != 3)
		key.mouse = true
		return key
	}
	data = inletMouse.ReplaceAllStringFunc(data, func(report string) string {
		parts := inletMouse.FindStringSubmatch(report)
		button, _ := strconv.Atoi(parts[1])
		press(button, parts[2] == "M")
		return ""
	})
	key.mouse = data == ""
	if data == "" || !nativeSession.Typing(data, source) {
		return key
	}
	key.answers = !key.closes
	data = inletHarmless.ReplaceAllString(data, "")
	key.sideways = inletSideways.MatchString(data)
	data = inletSideways.ReplaceAllString(data, "")
	for _, r := range data {
		if r < ' ' || r > 0x7f && r < 0xa0 {
			key.closes = true
			key.control = key.control || r != '\r' && r != '\n' && r != '\x1b'
			key.answers = key.answers && (r == '\r' || r == '\n' || r == '\t' || data == "\x1b")
		}
	}
	return key
}

// touch is session's record of keys. The caller holds mu.
func (i *inlets) touch(session string) *inletTouch {
	if i.touches == nil {
		i.touches = map[string]*inletTouch{}
	}
	if i.touches[session] == nil && len(i.touches) >= 1024 {
		// What is forgotten is not known: only an event after this says where a CLI is.
		i.touches, i.forgot = map[string]*inletTouch{}, time.Now().UnixMilli()
	}
	touch := i.touches[session]
	if touch == nil {
		touch = &inletTouch{}
		i.touches[session] = touch
	}
	return touch
}

// input takes what a pdmux viewer sends to a session, before it goes there. "" is a viewer that
// opened.
func (i *inlets) input(session, data, source string) {
	i.mu.Lock()
	defer i.mu.Unlock()
	now := time.Now().UnixMilli()
	touch := i.touch(session)
	touch.used = now
	if data == "" {
		return
	}
	typed := nativeSession.Typing(data, source)
	if typed {
		touch.count++
	}
	key := inletKeys(data, source)
	chord := typed && now-touch.control < inletChord.Milliseconds()
	if key.answers && !chord && key.closes && i.asks(touch.key) {
		return
	}
	switch {
	case key.mouse && !chord:
		if key.closes {
			touch.clicked = now
		}
	case chord || key.closes:
		touch.closed = now
	}
	if key.sideways {
		touch.sideways = now
	}
	if key.control {
		touch.control = now
	}
}

// asks is whether opencode has a dialog open in the terminal key, which takes the keys: it
// reports the end of one at once. Codex says that one is open until the tool it allowed has
// ended, so its keys always count.
func (i *inlets) asks(key string) bool {
	if key == "" || i.store == nil {
		return false
	}
	record, ok := i.store.Read(key)
	return ok && record.Adapter == "opencode" && record.State == activity.StateWaiting
}

// Typing is told of the keys a dispatch presses: with 0 before each, and with the process of
// the tmux command that presses it. With an error nothing is pressed.
type Typing func(pid int) error

func (t Typing) now(pid int) error {
	if t == nil {
		return nil
	}
	return t(pid)
}

// typing hears of the keys a dispatch presses in session.
func (i *inlets) typing(session string) Typing {
	return func(pid int) error {
		i.mu.Lock()
		defer i.mu.Unlock()
		if touch := i.touch(session); pid != 0 {
			i.marks.typedByOwn(pid)
		} else if !i.asks(touch.key) {
			touch.closed = time.Now().UnixMilli()
		}
		return nil
	}
}

// follow brings what is known of the keys in a native session up to date with what its engine
// says. named is when the CLI last named its conversation. The caller holds mu.
func (i *inlets) follow(session string, touch *inletTouch, seen *protocol.MuxActivity, named int64) {
	now := time.Now().UnixMilli()
	// Whether anybody at all did something since the event. A prompt the hooks reported is
	// the event's own.
	person := seen.HumanInputAt != nil && (seen.HumanInputBy == nil || seen.HumanInputBy.Source != activity.HumanPrompt) && *seen.HumanInputAt*1000+999 > named
	if !i.allOurs(session, touch, person, now) {
		touch.closed = now
	}
}

// untouched is whether the conversation the CLI's last event named is still the one its terminal
// shows. key is that terminal's, "" with a record that names none yet.
func (i *inlets) untouched(session, key string, look func() tmuxSight, seen *protocol.MuxActivity, record activity.HookRecord) bool {
	id, isTmux := strings.CutPrefix(session, "tmux:")
	var sight tmuxSight
	// shares are the sessions whose keys may reach the CLI.
	var shares []string
	if isTmux {
		sight = look()
		if found := sight.sessions[id]; found != nil {
			shares = found.shares
		}
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	touches := []*inletTouch{i.touch(session)}
	if key != "" {
		touches[0].key = key
	}
	last := i.since
	if isTmux {
		last = i.tmuxUnseen(sight)
	} else {
		i.follow(session, touches[0], seen, record.ConversationAt)
	}
	for _, other := range shares {
		touches = append(touches, i.touch("tmux:"+other))
	}
	for _, touch := range touches {
		if record.Adapter == "codex" && touch.sideways != 0 && touch.sideways >= record.PromptAt {
			// The thread that was left goes on, and its events name it: only a prompt says enough.
			return false
		}
		last = max(last, touch.closed, touch.words(record))
		if record.Adapter != "codex" || !isTmux {
			last = max(last, touch.clicked)
		}
	}
	return record.ConversationAt > max(last, i.forgot)
}

// words is when words that a tmux command typed count from. A prompt reported since they may have
// been typed is that of those words, or a later one. opencode reports no time of a prompt.
func (t *inletTouch) words(record activity.HookRecord) int64 {
	prompt := record.PromptAt
	if record.Adapter == "opencode" {
		prompt = max(prompt, record.ConversationAt)
	}
	if prompt > t.wordsFrom {
		return t.wordsFrom
	}
	return t.wordsTo
}

// allOurs is whether every input the engine of a native session counted went through this
// agent; `pdmux-agent sessions attach` sends its own.
func (i *inlets) allOurs(session string, touch *inletTouch, person bool, now int64) bool {
	if i.engineInputs == nil {
		return true
	}
	offset := int64(i.engineInputs(session)) - touch.count
	known := touch.offset
	if !touch.looked {
		touch.looked, touch.offset = true, offset
		return !person || offset == 0
	}
	if offset < known && now-touch.used < 2000 {
		// A key on its way: this agent has counted it and the engine has not.
		return true
	}
	touch.offset = offset
	return offset <= known
}
