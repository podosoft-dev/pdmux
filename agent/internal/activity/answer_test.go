package activity

import (
	"testing"
	"time"
)

// typing is ViewerKeys's first answer.
func typing(o *Observer, id, data string, at time.Time) bool {
	typed, _ := o.ViewerKeys(id, data, at)
	return typed
}

var (
	open    = Look{Open: true}
	settled = Look{Settled: true}
)

func TestViewerKeysAnswer(t *testing.T) {
	start := time.UnixMilli(1_797_000_000_000)
	newObserver := func() *Observer {
		return NewObserver(Options{Now: func() time.Time { return start }, TranscriptRoots: []string{}})
	}

	// TC-PDAGENT-359 changed (review of #69): a key on a look that found the question open was an answer
	// at once, and nothing checked what it did. Now it is held, and the look after it decides.
	t.Run("[TC-PDAGENT-359] keys typed while the CLI asks its own question are an answer once the next look agrees", func(t *testing.T) {
		o := newObserver()
		if !typing(o, "$1", "x", start) {
			t.Fatal("a key before any look must be typing")
		}
		o = newObserver()
		o.LookedAt("$1", open, start)
		if typing(o, "$1", "\x1b[B", start.Add(100*time.Millisecond)) {
			t.Fatal("an arrow key in an open question must be an answer")
		}
		if typing(o, "$1", "\r", start.Add(200*time.Millisecond)) {
			t.Fatal("Enter in an open question must be an answer")
		}
		if got := o.TmuxAnsweredAt("$1"); got != 0 {
			t.Fatalf("answered at %d before any look", got)
		}
		if typed := o.LookedAt("$1", settled, start.Add(time.Second)); typed != 0 || o.TmuxTypedAt("$1") != 0 {
			t.Fatalf("an answer became typing at %d", typed)
		}
		if got, want := o.TmuxAnsweredAt("$1"), start.Add(200*time.Millisecond).UnixMilli(); got != want {
			t.Fatalf("answered at %d, want %d", got, want)
		}
		if !typing(o, "$1", "a", start.Add(200*time.Millisecond+AnswerHold+time.Millisecond)) {
			t.Fatal("a key with no question open, past the answer's window, must be typing")
		}
	})

	t.Run("[TC-PDAGENT-360] keys after a key that may close the question wait for the next look", func(t *testing.T) {
		at := func(ms int) time.Time { return start.Add(time.Duration(ms) * time.Millisecond) }
		// A next question at the next look: the held keys answered it.
		o := newObserver()
		o.LookedAt("$1", open, at(0))
		typing(o, "$1", "1", at(100))
		if typing(o, "$1", "\r", at(300)) {
			t.Fatal("a key after the closing key must be held, not typing")
		}
		if typed := o.LookedAt("$1", open, at(900)); typed != 0 || o.TmuxTypedAt("$1") != 0 || o.TmuxAnsweredAt("$1") != at(300).UnixMilli() {
			t.Fatalf("question still open: typed %d/%d answered %d", typed, o.TmuxTypedAt("$1"), o.TmuxAnsweredAt("$1"))
		}
		// The question closed and the person typed on into the input box: typing at the first held key.
		o = newObserver()
		o.LookedAt("$1", open, at(0))
		typing(o, "$1", "\r", at(100))
		typing(o, "$1", "h", at(400))
		typing(o, "$1", "i", at(500))
		if typed := o.LookedAt("$1", Look{}, at(900)); typed != at(100).UnixMilli() || o.TmuxTypedAt("$1") != at(100).UnixMilli() {
			t.Fatalf("typed on after the question closed: got %d/%d, want %d", typed, o.TmuxTypedAt("$1"), at(100).UnixMilli())
		}
		// A look later than AnswerHold is no clear look: typing, even if a question is open by then.
		o = newObserver()
		o.LookedAt("$1", open, at(0))
		typing(o, "$1", "\r", at(100))
		typing(o, "$1", "y", at(200))
		if typed := o.LookedAt("$1", open, at(100).Add(AnswerHold+time.Millisecond)); typed != at(100).UnixMilli() {
			t.Fatalf("a late look must make the held key typing, got %d", typed)
		}
		// No look at all: the next key settles the held ones as typing and is typing itself.
		o = newObserver()
		o.LookedAt("$1", open, at(0))
		typing(o, "$1", "\r", at(100))
		typing(o, "$1", "y", at(200))
		if !typing(o, "$1", "z", at(100).Add(AnswerHold+time.Second)) || o.TmuxTypedAt("$1") != at(100).UnixMilli() {
			t.Fatalf("held keys with no look in time must be typing, typed %d", o.TmuxTypedAt("$1"))
		}
		// Esc, Ctrl+C and Ctrl+D stop the CLI: typing, even while it asks.
		for _, key := range []string{"\x1b", "\x03", "\x04"} {
			o = newObserver()
			o.LookedAt("$1", open, at(0))
			if !typing(o, "$1", key, at(100)) {
				t.Fatalf("%q while the CLI asks must be typing", key)
			}
		}
	})

	t.Run("[TC-PDAGENT-363] a running turn or an idle CLI with an empty box settles held keys as an answer; text, a prompt or no look make them typing", func(t *testing.T) {
		at := func(ms int) time.Time { return start.Add(time.Duration(ms) * time.Millisecond) }
		answered := func(o *Observer, look Look, keys ...string) (int64, int64) {
			o.LookedAt("$1", open, at(0))
			for i, key := range keys {
				typing(o, "$1", key, at(100+100*i))
			}
			return o.LookedAt("$1", look, at(100+100*len(keys)+250)), o.TmuxTypedAt("$1")
		}
		// `1` then Enter out of habit, the turn runs on: an answer.
		o := newObserver()
		if typed, all := answered(o, settled, "1", "\r"); typed != 0 || all != 0 || o.TmuxAnsweredAt("$1") != at(200).UnixMilli() {
			t.Fatalf("1 then Enter: typed %d/%d answered %d", typed, all, o.TmuxAnsweredAt("$1"))
		}
		// "No, and say what to do": the row, a sentence and Enter; the CLI goes on with it.
		o = newObserver()
		if typed, _ := answered(o, settled, "\x1b[B", "\x1b[B", "\r", "u", "s", "e", " ", "x", "\r"); typed != 0 {
			t.Fatalf("the instruction row's sentence became typing at %d", typed)
		}
		// Text in the input box: typing at the first held key.
		o = newObserver()
		if typed, _ := answered(o, Look{}, "1", "h", "i"); typed != at(100).UnixMilli() {
			t.Fatalf("text in the box: typed %d, want %d", typed, at(100).UnixMilli())
		}
		// A person's prompt submitted since: typing, even with an empty box (a message queued behind the turn).
		o = newObserver()
		if typed, _ := answered(o, Look{Settled: true, PromptAt: at(100).Unix()}, "1", "h", "\r"); typed != at(100).UnixMilli() {
			t.Fatalf("a submitted prompt: typed %d", typed)
		}
		// A prompt older than the closing key does not count.
		o = newObserver()
		if typed, _ := answered(o, Look{Settled: true, PromptAt: start.Add(-time.Hour).Unix()}, "1", "\r"); typed != 0 {
			t.Fatalf("an old prompt made typing at %d", typed)
		}
		// Shortly after an answer that closed the question, a key is held again and the look decides.
		o = newObserver()
		answered(o, settled, "1")
		if typing(o, "$1", "\r", at(800)) {
			t.Fatal("Enter just after an answer must be held, not typing")
		}
		if typed := o.LookedAt("$1", settled, at(1000)); typed != 0 || o.TmuxAnsweredAt("$1") != at(800).UnixMilli() {
			t.Fatalf("Enter on an empty box after the answer: typed %d answered %d", typed, o.TmuxAnsweredAt("$1"))
		}
		if typing(o, "$1", "h", at(1500)) {
			t.Fatal("a key just after an answer must be held")
		}
		if typed := o.LookedAt("$1", Look{}, at(1700)); typed != at(1500).UnixMilli() {
			t.Fatalf("typing after the answer: %d", typed)
		}
		// Past the window, and after typing, keys are typing at once.
		if !typing(o, "$1", "x", at(1800)) {
			t.Fatal("after typing, keys are typing")
		}
		o = newObserver()
		answered(o, settled, "1")
		if !typing(o, "$1", "x", at(100).Add(AnswerHold+time.Second)) {
			t.Fatal("a key long after the answer must be typing")
		}
		// Every key that may be an answer asks for a look, an arrow too: an arrow in an
		// input box the question left recalls an old prompt (review of #69).
		o = newObserver()
		o.LookedAt("$1", open, at(0))
		if _, look := o.ViewerKeys("$1", "\x1b[A", at(50)); !look {
			t.Fatal("an arrow key must ask for a look")
		}
		if _, look := o.ViewerKeys("$1", "1", at(100)); !look {
			t.Fatal("a key that may close the question must ask for a look")
		}
	})

	t.Run("[TC-PDAGENT-368] only a fresh look before a key and a look after it that agrees make an answer", func(t *testing.T) {
		at := func(ms int) time.Time { return start.Add(time.Duration(ms) * time.Millisecond) }
		// The reviewer's three: a paste, one key on a heartbeat-old look, a prompt and Enter in one frame.
		o := newObserver()
		o.LookedAt("$1", open, at(0))
		if !typing(o, "$1", "\x1b[200~fix the failing test please\x1b[201~", at(100)) || o.Holding("$1") {
			t.Fatal("a paste while the CLI asks must be typing")
		}
		o = newObserver()
		o.LookedAt("$1", open, at(0))
		if !typing(o, "$1", "f", at(0).Add(FreshLook+time.Millisecond)) {
			t.Fatal("a key on a look older than FreshLook must be typing")
		}
		o = newObserver()
		o.LookedAt("$1", open, at(0))
		if !typing(o, "$1", "do something else\r", at(300)) || o.TmuxAnsweredAt("$1") != 0 {
			t.Fatal("a prompt and its Enter in one frame must be typing")
		}
		// A sentence in one frame is an answer only in a text field of the dialog itself.
		o = newObserver()
		o.LookedAt("$1", Look{Open: true, Field: true}, at(0))
		if typing(o, "$1", "do not write any file", at(100)) {
			t.Fatal("a sentence in the dialog's own text field must be held")
		}
		if typed := o.LookedAt("$1", open, at(400)); typed != 0 || o.TmuxAnsweredAt("$1") != at(100).UnixMilli() {
			t.Fatalf("the field's sentence: typed %d answered %d", typed, o.TmuxAnsweredAt("$1"))
		}
		// A look that began before a key says nothing about it: the key waits for the next one.
		o = newObserver()
		o.LookedAt("$1", open, at(0))
		typing(o, "$1", "1", at(300))
		if typed := o.LookedAt("$1", settled, at(250)); typed != 0 || o.TmuxAnsweredAt("$1") != 0 || !o.Holding("$1") {
			t.Fatalf("a look begun before the key settled it: typed %d answered %d", typed, o.TmuxAnsweredAt("$1"))
		}
		if typed := o.LookedAt("$1", Look{}, at(550)); typed != at(300).UnixMilli() {
			t.Fatalf("the look after the key found text in the box: typed %d", typed)
		}
		// Keys during a look: the ones before it are settled, the rest wait (a sentence typed key by key).
		o = newObserver()
		o.LookedAt("$1", open, at(0))
		typing(o, "$1", "d", at(100))
		typing(o, "$1", "o", at(300))
		if typed := o.LookedAt("$1", open, at(200)); typed != 0 || o.TmuxAnsweredAt("$1") != at(100).UnixMilli() || !o.Holding("$1") {
			t.Fatalf("partly settled: typed %d answered %d", typed, o.TmuxAnsweredAt("$1"))
		}
		// Held keys turned to typing are named once, for the heartbeat.
		o = newObserver()
		o.LookedAt("$1", open, at(0))
		typing(o, "$1", "1", at(100))
		o.LookedAt("$1", Look{}, at(400))
		if got := o.TakeTurned(); len(got) != 1 || got[0] != "$1" || len(o.TakeTurned()) != 0 {
			t.Fatalf("turned %v", got)
		}
	})

	t.Run("[TC-PDAGENT-368] the real CLI's seven cases (Claude Code 2.1.347) keep their outcome", func(t *testing.T) {
		// Key times from the real run's records, a look every 250 ms as lookSoon brings them.
		type key struct {
			ms   int
			data string
		}
		typedBy := map[*Observer]bool{} // keys the agent stamps as typing (tmuxTyped)
		run := func(before Look, keys []key, during Look, after Look) *Observer {
			o := newObserver()
			o.LookedAt("$1", before, start)
			next := 250
			for _, k := range keys {
				for next <= k.ms {
					o.LookedAt("$1", during, start.Add(time.Duration(next)*time.Millisecond))
					next += 250
				}
				if typing(o, "$1", k.data, start.Add(time.Duration(k.ms)*time.Millisecond)) {
					typedBy[o] = true
				}
			}
			o.LookedAt("$1", after, start.Add(time.Duration(keys[len(keys)-1].ms+250)*time.Millisecond))
			return o
		}
		sentence := func(from int, text string, step int) []key {
			var keys []key
			for i, r := range text {
				keys = append(keys, key{from + i*step, string(r)})
			}
			return keys
		}
		idle := Look{Settled: true}
		c3 := append([]key{{0, "\x1b[B"}, {300, "\x1b[B"}, {900, "\t"}}, sentence(1500, "do not write any file, reply with the word skipped", 60)...)
		c3 = append(c3, key{1500 + 50*60 + 60, "\r"})
		cases := []struct {
			name           string
			o              *Observer
			answer, typing bool
		}{
			{"c1 permission, 1", run(open, []key{{0, "1"}}, idle, idle), true, false},
			{"c2 1 then Enter 252 ms later", run(open, []key{{0, "1"}, {252, "\r"}}, idle, idle), true, false},
			{"c3 the No row, Tab and a sentence", run(open, c3, open, Look{Settled: true}), true, false},
			{"c4 a choice: Down, Down, Enter", run(open, []key{{0, "\x1b[B"}, {401, "\x1b[B"}, {801, "\r"}}, open, idle), true, false},
			{"c5 Esc at a permission", run(open, []key{{0, "\x1b"}}, idle, idle), false, true},
			{"c6 a sentence with no question open", run(idle, sentence(0, "please list the files here\r", 60), Look{}, idle), false, true},
			{"c7 a sentence during a busy turn", run(idle, sentence(0, "after that also say hello\r", 25), Look{}, idle), false, true},
		}
		for _, c := range cases {
			if answered, typed := c.o.TmuxAnsweredAt("$1") != 0, typedBy[c.o] || c.o.TmuxTypedAt("$1") != 0; answered != c.answer || typed != c.typing {
				t.Errorf("%s: answered %v typed %v, want %v %v", c.name, answered, typed, c.answer, c.typing)
			}
		}
	})

	t.Run("[TC-PDAGENT-368] a profile with no rule for its input box shows text in it", func(t *testing.T) {
		profile := Profile{ID: "nobox"}
		if v := ReadScreen(profile, Screen{Lines: []string{"> "}, CursorY: 0}); v.Boxed || !v.Read {
			t.Fatalf("no input-box rule: boxed %v read %v", v.Boxed, v.Read)
		}
		o := newObserver()
		o.memory["%1"] = &remembered{verdict: ScreenVerdict{Read: true}}
		if text, read := o.InputBox("%1"); !text || !read {
			t.Fatalf("a box nobody can read must count as text: %v %v", text, read)
		}
	})
}
