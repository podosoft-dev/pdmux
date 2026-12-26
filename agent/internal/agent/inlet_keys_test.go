//go:build linux || darwin

package agent

import (
	"cmp"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// saidAt is a record whose CLI said at (Unix milliseconds) that a person wrote in the
// conversation on its screen.
func saidAt(cli string, at int64) activity.HookRecord {
	return activity.HookRecord{Adapter: cli, State: activity.StateIdle, At: at, PromptAt: at, Conversation: inletTalk, ConversationAt: at}
}

// tmuxHost answers askTmux: its facts, and the messages of a server that ran commands.
type tmuxHost struct {
	facts    []string
	messages []string
	// alone is a server with no client attached, which shows no message.
	alone bool
	asked int
	// clock is what the server says of now, "" for 06:48.
	clock string
}

func (h *tmuxHost) ask(_ context.Context, mark string) string {
	h.asked++
	h.ran("client-1", "list-panes -a")
	h.ran("client-1", "display-message -p "+mark)
	out := strings.Join(h.facts, "\n") + "\n" + mark + "\n"
	if h.alone {
		return out
	}
	for n := len(h.messages) - 1; n >= 0; n-- {
		out += h.messages[n] + "\n"
	}
	return out
}

func (h *tmuxHost) ran(client, command string) {
	h.messages = append(h.messages, cmp.Or(h.clock, "06:48")+": "+client+" command: "+command)
}

func TestInletKeys(t *testing.T) {
	ago := func(ms int64) int64 { return time.Now().UnixMilli() - ms }
	typedNow := func() *protocol.MuxActivity { return &protocol.MuxActivity{HumanInputAt: new(time.Now().Unix())} }
	none := func() tmuxSight { return tmuxSight{} }

	for _, c := range []struct {
		name, data, source string
		codex, opencode    bool
	}{
		{"[TC-PDCOORD-343] text", "half a thought, /new and 修正 🚀", "", true, true},
		{"[TC-PDCOORD-343] a paste on one line", "\x1b[200~one line\x1b[201~", "", true, true},
		{"[TC-PDCOORD-343] up and down", "\x1b[A\x1bOB", "", true, true},
		{"[TC-PDCOORD-343] backspace and delete", "\x7f\x1b[3~", "", true, true},
		{"[TC-PDCOORD-343] a wheel", "\x1b[<64;3;4M", "", true, true},
		{"[TC-PDCOORD-343] a wheel sent as keys", "\x1bOA", "wheel", true, true},
		{"[TC-PDCOORD-343] the mouse moved and let go", "\x1b[<35;3;4M\x1b[<0;3;4m", "", true, true},
		{"[TC-PDCOORD-343] the terminal's own answer", "\x1b[?1;2c", "", true, true},
		{"[TC-PDCOORD-343] a focus report", "\x1b[I", "", true, true},
		{"[TC-PDCOORD-342] left, which opens Codex's list of conversations", "\x1b[D", "", false, true},
		{"[TC-PDCOORD-342] right, which shows one of them", "\x1bOC", "", false, true},
		{"[TC-PDCOORD-343] enter", "/new\r", "", false, false},
		{"[TC-PDCOORD-343] a paste with a line end", "\x1b[200~one\ntwo\x1b[201~", "", false, false},
		{"[TC-PDCOORD-343] tab", "\t", "", false, false},
		{"[TC-PDCOORD-343] a control key", "\x18", "", false, false},
		{"[TC-PDCOORD-343] escape", "\x1b", "", false, false},
		{"[TC-PDCOORD-343] alt and a letter", "\x1bn", "", false, false},
		{"[TC-PDCOORD-343] a function key", "\x1bOQ", "", false, false},
		{"[TC-PDCOORD-343] a cursor key with ctrl", "\x1b[1;5D", "", false, false},
		{"[TC-PDCOORD-343] a press of the mouse", "\x1b[<0;3;4M", "", false, false},
		{"[TC-PDCOORD-343] a press in the older encoding", "\x1b[M #$", "", false, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			for cli, want := range map[string]bool{"codex": c.codex, "opencode": c.opencode} {
				i := inlets{}
				record := saidAt(cli, ago(1000))
				i.input("native:x", c.data, c.source)
				if got := i.untouched("native:x", "", none, typedNow(), record); got != want {
					t.Errorf("%s: open %v, want %v", cli, got, want)
				}
				// An event that does not say what is on the screen says nothing of it.
				record.At = ago(-1)
				if got := i.untouched("native:x", "", none, typedNow(), record); got != want {
					t.Errorf("%s: open %v after an event that names no conversation, want %v", cli, got, want)
				}
				if !i.untouched("native:x", "", none, typedNow(), saidAt(cli, ago(-1))) {
					t.Errorf("%s: closed after its next prompt", cli)
				}
			}
		})
	}

	t.Run("[TC-PDCOORD-342] after Left or Right the end of a turn of the thread that was left does not open the way in", func(t *testing.T) {
		i := inlets{}
		i.input("native:x", "\x1b[D", "")
		record := saidAt("codex", ago(1000))
		record.ConversationAt = ago(-1)
		if i.untouched("native:x", "", none, typedNow(), record) {
			t.Error("open")
		}
		// After an Enter alone it does: that is how a person allows a tool.
		i = inlets{}
		i.input("native:x", "\r", "")
		if !i.untouched("native:x", "", none, typedNow(), record) {
			t.Error("closed after an approval")
		}
	})

	t.Run("[TC-PDCOORD-343] the key after a control key belongs to it, also when the CLI said something in between", func(t *testing.T) {
		i := inlets{}
		i.input("native:x", "\x18", "")
		time.Sleep(3 * time.Millisecond)
		record := saidAt("opencode", ago(0))
		time.Sleep(3 * time.Millisecond)
		i.input("native:x", "n", "")
		if i.untouched("native:x", "", none, typedNow(), record) {
			t.Error("open after ctrl+x n")
		}
		i.touches["native:x"].control -= inletChord.Milliseconds()
		record = saidAt("opencode", ago(-1))
		time.Sleep(3 * time.Millisecond)
		i.input("native:x", "n", "")
		if !i.untouched("native:x", "", none, typedNow(), record) {
			t.Error("closed by a letter long after a control key")
		}
	})

	t.Run("[TC-PDCOORD-390] a click closes nothing in Codex in tmux; in a native session, in opencode or mixed with keys it does", func(t *testing.T) {
		const press, release, right, old = "\x1b[<0;3;4M", "\x1b[<0;3;4m", "\x1b[<2;3;4M", "\x1b[M #$"
		for data, mouse := range map[string]bool{press: true, press + release: true, right: true, old: true, press + "\r": false, "\x18" + press: false} {
			for _, session := range []string{"tmux:0", "native:x"} {
				for _, cli := range []string{"codex", "opencode"} {
					i := inlets{}
					record := saidAt(cli, ago(1000))
					open := func() bool { return i.untouched(session, "", none, &protocol.MuxActivity{}, record) }
					if !open() {
						t.Fatalf("%s %s: closed before", session, cli)
					}
					i.input(session, data, "")
					if got, want := open(), mouse && cli == "codex" && session == "tmux:0"; got != want {
						t.Errorf("%s %s %q: open %v, want %v", session, cli, data, got, want)
					}
				}
			}
		}
	})

	t.Run("[TC-PDCOORD-390] a click is judged for the CLI asked about, not for the one looked at before", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		codex, opencode := saidAt("codex", ago(2000)), saidAt("opencode", ago(1000))
		for key, record := range map[string]*activity.HookRecord{"n-cx": &codex, "n-oc": &opencode} {
			record.PID = 600
			if err := store.Write(key, *record); err != nil {
				t.Fatal(err)
			}
		}
		kept := filepath.Join(t.TempDir(), "inlet-tmux.json")
		sight := tmuxSight{server: "1", sessions: map[string]*tmuxSeen{"0": {}}}
		i := inlets{store: store, keptPath: kept}
		open := func(i *inlets, key string, record activity.HookRecord) bool {
			return i.untouched("tmux:0", key, none, &protocol.MuxActivity{}, record)
		}
		if !open(&i, "n-cx", codex) {
			t.Fatal("closed before")
		}
		i.input("tmux:0", "\x1b[<0;3;4M", "")
		if open(&i, "n-oc", opencode) {
			t.Error("opencode open after a click")
		}
		if !open(&i, "n-cx", codex) {
			t.Error("Codex closed after a click")
		}
		// The agent after this one knows the click too.
		if err := i.keepTmux(sight); err != nil {
			t.Fatal(err)
		}
		next := inlets{store: store, keptPath: kept}
		next.recallTmux(sight)
		if open(&next, "n-oc", opencode) || !open(&next, "n-cx", codex) {
			t.Error("the click was not kept as a click")
		}
	})

	t.Run("[TC-PDCOORD-343] a key that answers opencode's open dialog leaves the way in open, any other one does not", func(t *testing.T) {
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		key := activity.NativeKey(inletNative)
		for _, c := range []struct {
			cli, state, data string
			open             bool
		}{
			{"opencode", activity.StateWaiting, "\r", true},
			{"opencode", activity.StateWaiting, "\t", true},
			{"opencode", activity.StateWaiting, "\x1b", true},
			{"opencode", activity.StateWaiting, "\x18", false},
			{"opencode", activity.StateWaiting, "\x1bn", false},
			{"opencode", activity.StateWaiting, "\x1b[<0;3;4M", false},
			{"opencode", activity.StateIdle, "\r", false},
			{"codex", activity.StateWaiting, "\r", false},
		} {
			i := inlets{store: store}
			record := saidAt(c.cli, ago(1000))
			record.State, record.PID = c.state, 600
			if err := store.Write(key, record); err != nil {
				t.Fatal(err)
			}
			open := func() bool { return i.untouched("native:x", key, none, &protocol.MuxActivity{}, record) }
			if !open() {
				t.Fatalf("%+v: closed before the key", c)
			}
			i.input("native:x", c.data, "")
			if c.data == "\t" {
				i.input("native:x", "\r", "")
			}
			if got := open(); got != c.open {
				t.Errorf("%s %s %q: open %v", c.cli, c.state, c.data, got)
			}
		}
	})

	t.Run("[TC-PDCOORD-343] keys that reached a native session another way close the way in, and a key still on its way does not", func(t *testing.T) {
		engine := uint64(5)
		i := inlets{engineInputs: func(string) uint64 { return engine }}
		open := func() bool {
			return i.untouched("native:x", "", none, typedNow(), saidAt("opencode", ago(1000)))
		}
		if open() {
			t.Error("open after keys nobody passed on")
		}
		i = inlets{engineInputs: i.engineInputs}
		if !i.untouched("native:x", "", none, &protocol.MuxActivity{}, saidAt("opencode", ago(1000))) {
			t.Error("closed with nothing typed since the event")
		}
		i.input("native:x", "a", "")
		if !open() {
			t.Error("closed by a key the engine has not counted yet")
		}
		engine++
		if !open() {
			t.Error("closed by a letter of a viewer's")
		}
		engine++
		if open() || open() {
			t.Error("open after a key from elsewhere")
		}

		// A key of a viewer's that never arrived must not hide one from elsewhere.
		i = inlets{engineInputs: i.engineInputs}
		_ = i.untouched("native:x", "", none, &protocol.MuxActivity{}, saidAt("opencode", ago(1000)))
		i.input("native:x", "a", "")
		i.touches["native:x"].used -= 5000
		if !open() {
			t.Error("closed by a key that was lost")
		}
		engine++
		if open() {
			t.Error("open after a key from elsewhere, hidden by one that was lost")
		}
	})

	t.Run("[TC-PDCOORD-345] in a native session nothing is known of the keys from before this agent, until a prompt after it started", func(t *testing.T) {
		i := inlets{since: ago(500)}
		for _, cli := range []string{"codex", "opencode"} {
			if i.untouched("native:x", "", none, &protocol.MuxActivity{}, saidAt(cli, ago(1000))) {
				t.Errorf("%s: open", cli)
			}
			if !i.untouched("native:x", "", none, &protocol.MuxActivity{}, saidAt(cli, ago(-1))) {
				t.Errorf("%s: closed after its next prompt", cli)
			}
		}
	})

	t.Run("[TC-PDCOORD-345] an agent starts with the way in closed, and looks at tmux itself", func(t *testing.T) {
		before := time.Now().UnixMilli()
		a := New(Options{URL: "ws://127.0.0.1:1", LedgerStore: &memoryStore{}})
		if a.inlets.since < before || a.inlets.askTmux == nil || a.inlets.watch.start == nil {
			t.Errorf("since %d", a.inlets.since)
		}
		dir := t.TempDir()
		t.Setenv("PDMUX_STATE_DIR", dir)
		if a = New(Options{URL: "ws://127.0.0.1:1"}); a.inlets.keptPath != filepath.Join(dir, tmuxKeptFile) {
			t.Errorf("keeps what it saw in tmux in %q", a.inlets.keptPath)
		}
	})

	t.Run("[TC-PDCOORD-343] more sessions than are kept close the way in of the ones that were forgotten", func(t *testing.T) {
		i := inlets{}
		i.input("native:x", "/new\r", "")
		record := saidAt("opencode", ago(1000))
		for n := range 1024 {
			i.input(fmt.Sprint("native:", n), "a", "")
		}
		if len(i.touches) > 1024 || i.touches["native:x"] != nil {
			t.Fatalf("%d kept", len(i.touches))
		}
		if i.untouched("native:x", "", none, &protocol.MuxActivity{}, record) {
			t.Error("open")
		}
	})
}

func TestInletTmuxKeys(t *testing.T) {
	const mine, other = "tmux:$1", "tmux:$2"
	attached := time.Now().Unix() - 60
	// said is a session whose clients last did something at last.
	said := func(id string, last int64) string {
		return fmt.Sprintf("S $%s %d %d 00000on 9:9 name %s", id, last, attached, id)
	}
	client := func(id string, pid int, last, attached int64) string {
		return fmt.Sprintf("C $%s %d %d %d attached,UTF-8", id, pid, last, attached)
	}
	// newHost is a server with a session of a viewer's, and one that somebody else works in.
	newHost := func() (*tmuxHost, *inlets, func() int64) {
		h := &tmuxHost{facts: []string{said("1", attached), said("2", attached), "P $1 %1 @1 0 0 1 one", "P $2 %2 @2 3 1 1 two", client("1", 70, attached, attached), client("2", 90, attached, attached)}}
		i := &inlets{askTmux: h.ask, viewers: func(string) []int { return []int{70} }}
		_ = i.lookTmux(context.Background())
		// The prompt was reported before that look.
		at := i.marks.at - 1
		return h, i, func() int64 { return at }
	}
	// open is after a prompt at.
	open := func(i *inlets, session string, at int64) bool {
		return i.untouched(session, "", func() tmuxSight { return i.lookTmux(context.Background()) }, &protocol.MuxActivity{}, saidAt("codex", at))
	}

	t.Run("[TC-PDCOORD-364] a tmux client from outside pdmux closes the way in with what it presses, not by being attached", func(t *testing.T) {
		h, i, at := newHost()
		now := time.Now().Unix()
		h.facts = append(h.facts, client("1", 71, now+1, now+1))
		h.facts[0] = fmt.Sprintf("S $1 %d %d 00000on 9:9 name 1", now+1, now+1)
		if !open(i, mine, at()) {
			t.Fatal("closed by a client that only attached")
		}
		h.facts[6] = client("1", 71, now+3, now+1)
		if open(i, mine, at()) {
			t.Error("open after it pressed something")
		}
		// It leaves, and a viewer's letter hides its time.
		h.facts = h.facts[:6]
		i.touches[mine].used = (now + 9) * 1000
		h.facts[0] = said("1", now+9)
		if open(i, mine, at()) {
			t.Error("open once it left, before an event")
		}
		if !open(i, mine, (now+3)*1000+400) {
			t.Error("closed after the event of the same second, which is mostly that of its Enter")
		}
		// One that came, pressed something and left between two looks.
		h, i, at = newHost()
		h.facts[0] = said("1", now+2)
		if open(i, mine, at()) {
			t.Error("open after a key nobody accounts for")
		}
		h, i, at = newHost()
		h.facts[0] = said("1", time.Now().Unix())
		i.input(mine, "draft", "")
		if !open(i, mine, at()) {
			t.Error("closed by a letter of pdmux's own viewer")
		}
	})

	t.Run("[TC-PDCOORD-364] a window in two sessions leaves the way in open until a key in either of them", func(t *testing.T) {
		now := time.Now().Unix()
		share := func() (*tmuxHost, *inlets, func() int64) {
			h, i, at := newHost()
			h.facts = append(h.facts, "P $2 %1 @1 4 0 0 one")
			if !open(i, mine, at()) {
				t.Fatal("closed by the other session alone")
			}
			return h, i, at
		}
		h, i, at := share()
		h.facts[5] = client("2", 90, now+2, attached)
		if open(i, mine, at()) {
			t.Error("open after a key in the other session")
		}
		_, i, at = share()
		i.input(other, "/new\r", "")
		if open(i, mine, at()) {
			t.Error("open after an Enter of pdmux's viewer of the other session")
		}
		_, i, _ = share()
		i.input(other, "\x1b[D", "")
		record := saidAt("codex", at())
		record.ConversationAt = time.Now().UnixMilli() + 1
		if i.untouched(mine, "", func() tmuxSight { return i.lookTmux(context.Background()) }, &protocol.MuxActivity{}, record) {
			t.Error("open after a Left in the other session")
		}
	})

	t.Run("[TC-PDCOORD-343] a command that types into the pane closes its way in, and no other one does", func(t *testing.T) {
		for command, closes := range map[string][2]bool{
			`send-keys -t "%1" /new Enter`:            {true, false},
			`send-keys -l -t "%1" "a\nb \"q\" -t %2"`: {true, false},
			`send-keys -t "%2" Enter`:                 {false, true},
			`send-keys Enter`:                         {false, false},
			`paste-buffer -d -p -b buf -t "%1"`:       {true, false},
			`paste-buffer -p -b "x -t %2 " -t "%1"`:   {true, false},
			`pipe-pane -I -t "%1" "echo /new"`:        {true, false},
			`send-keys -R -t "%1"`:                    {false, false},
			`send-keys -K -c /dev/pts/3 Enter`:        {false, false},
			`pipe-pane -o -t "%1" "cat -I"`:           {false, false},
			`new-session -d -s g -t a`:                {false, false},
			`link-window -s b:0 -t a:5`:               {false, false},
			`send-keys -X -t "%1" cancel`:             {false, false},
			`send-keys -M`:                            {false, false},
			`bind-key x send-keys Enter`:              {false, false},
			`display-message -p "send-keys -t %1"`:    {false, false},
			`set-option -g status off`:                {false, false},
		} {
			for _, client := range []string{"client-5", "client-5[bob]", "/dev/pts/7"} {
				h, i, at := newHost()
				h.ran(client, command)
				if got := [2]bool{!open(i, mine, at()), !open(i, other, at())}; got != closes {
					t.Errorf("%s from %s: closed %v, want %v", command, client, got, closes)
				}
			}
		}
		h, i, at := newHost()
		h.messages = append(h.messages, `06:48: /dev/pts/7 key x: send-keys -t "%1" Enter`, `06:48: client-5 message: no current client`)
		if open(i, mine, at()) {
			t.Error("open after a key that is bound to keys")
		}
		h, i, at = newHost()
		h.messages = append(h.messages, `06:48: command: send-keys -t "%1" Enter`)
		if open(i, mine, at()) {
			t.Error("open after keys of a command with no client")
		}
	})

	t.Run("[TC-PDCOORD-363] a command closes the way in of the sessions its target can mean, and of no other one", func(t *testing.T) {
		for target, closes := range map[string][2]bool{
			`"$1"`: {true, false}, `@2`: {false, true}, `"%2"`: {false, true},
			`"name 1"`: {true, false}, `"=name 1:"`: {true, false}, `"name 2:3"`: {false, true}, `"name 2:two.1"`: {false, true},
			`"name 2:t"`: {false, true}, `"name 2:!"`: {false, true}, `"name 2.%2"`: {false, true}, `"name 1:one"`: {true, false},
			// The beginning and a pattern of a name, which are nothing where two fit.
			`"*e 1"`: {true, false}, `"name [!1]:"`: {false, true}, `nam`: {false, false}, `"=nam:"`: {false, false}, `"na*"`: {false, false},
			// Looked for in the session that was current: a pane, a window.
			`0`: {true, false}, `1`: {false, true}, `3`: {false, true}, `:3`: {false, true}, `two`: {false, true}, `on.0`: {true, false}, `0.0`: {true, false},
			`other`: {false, false}, `other:`: {false, false}, `"name 1:9"`: {false, false}, `{last}`: {false, false}, `"$7"`: {false, false}, `"%9"`: {false, false},
		} {
			for _, command := range []string{"send-keys -t " + target + " x Enter", "send-keys -l -N 2 -t " + target + " /x", "paste-buffer -p -b b -t " + target} {
				h, i, at := newHost()
				h.ran("client-5", command)
				if got := [2]bool{!open(i, mine, at()), !open(i, other, at())}; got != closes {
					t.Errorf("%s: closed %v, want %v", command, got, closes)
				}
			}
		}
		h, i, at := newHost()
		h.ran("client-5", `send-keys -t "=name 1" x`)
		h.messages = append(h.messages, "06:48: client-5 message: can't find pane: =name 1")
		if !open(i, mine, at()) {
			t.Error("closed by a command that found no pane")
		}
		h.ran("client-5", `send-keys -t "name 1" x`)
		if open(i, mine, at()) {
			t.Error("open after one that did")
		}
	})

	t.Run("[TC-PDCOORD-363] a prompt that a script typed leaves the way in open once it is reported, and a key that may leave the conversation does not", func(t *testing.T) {
		for keys, want := range map[string]bool{
			`"hello, 日本語 🚀" Enter`: true, `Enter`: true, `"what is a/b?" C-m`: false, `/new Enter`: false, `" /new" Enter`: false,
			`C-c`: false, `Escape`: false, `escape`: false, `"a\n/new" Enter`: false, `"a\nb" Enter`: true, `\033`: false, `M-n`: false, `F2`: false, `Up Enter`: true, `Left`: false, `BTab`: false,
		} {
			h, i, _ := newHost()
			i.marks.at -= 100
			h.ran("client-5", `send-keys -t "%1" `+keys)
			at := time.Now().UnixMilli() - 1
			if i.marks.at >= at {
				t.Fatal("the event is not after the look before")
			}
			if got := open(i, mine, at); got != want {
				t.Errorf("%s: open %v", keys, got)
			}
			if !open(i, mine, time.Now().UnixMilli()+1) {
				t.Errorf("%s: closed after the next event", keys)
			}
		}
		// The end of a turn between the same two looks is no report of the words.
		for cli, want := range map[string]bool{"codex": false, "opencode": true} {
			h, i, at := newHost()
			h.ran("client-5", `paste-buffer -t "%1"`)
			i.marks.at -= 100
			record := saidAt(cli, at()-100)
			record.ConversationAt = i.marks.at + 1
			if got := i.untouched(mine, "", func() tmuxSight { return i.lookTmux(t.Context()) }, &protocol.MuxActivity{}, record); got != want {
				t.Errorf("%s: open %v after the end of a turn", cli, got)
			}
		}
		h, i, _ := newHost()
		h.ran("client-5", `send-keys -t "%1" Left`)
		i.lookTmux(t.Context())
		record := saidAt("codex", time.Now().UnixMilli()-1000)
		record.ConversationAt = time.Now().UnixMilli() + 1
		if i.untouched(mine, "", func() tmuxSight { return i.lookTmux(t.Context()) }, &protocol.MuxActivity{}, record) {
			t.Error("open after Left and an event of the thread that was left")
		}
	})

	t.Run("[TC-PDCOORD-364] a key that was seen is kept when the agent's own client takes its trace away, also for the next agent", func(t *testing.T) {
		now := time.Now().Unix()
		file := filepath.Join(t.TempDir(), tmuxKeptFile)
		h := &tmuxHost{facts: []string{said("1", now), "P $1 %1 @1 0 0 1 one"}, alone: true}
		agent := func(path string) *inlets {
			i := &inlets{askTmux: h.ask, keptPath: path}
			i.watch.start = func(context.Context, string) *tmuxHeld {
				h.alone, h.facts = false, []string{fmt.Sprintf("S $1 %d %d 00000on 9:9 name 1", now+1, now+1), h.facts[1]}
				return &tmuxHeld{pid: 33, stop: func() {}, gone: make(chan struct{})}
			}
			return i
		}
		at := (now - 5) * 1000
		blocked := agent(filepath.Join(file, "none"))
		if err := os.WriteFile(file, []byte("no JSON"), 0o600); err != nil {
			t.Fatal(err)
		}
		if open(blocked, mine, at) || !h.alone {
			t.Fatal("attached with the key kept nowhere")
		}
		first := agent(file)
		if open(first, mine, at) || h.alone || open(first, mine, at) {
			t.Error("open once the agent's client was attached")
		}
		if next := agent(file); open(next, mine, at) || !open(next, mine, (now+2)*1000) {
			t.Error("the next agent does not know of the key, or of nothing else")
		}
		h.facts[0] = strings.Replace(h.facts[0], "9:9", "8:8", 1)
		if !open(agent(file), mine, at) {
			t.Error("closed by a key in another server")
		}
	})

	t.Run("[TC-PDCOORD-343] the keys of a dispatch are known as its own by the process that pressed them", func(t *testing.T) {
		h, i, at := newHost()
		_ = i.typing(mine)(5)
		h.ran("client-5", `send-keys -t "%1" Enter`)
		if !open(i, mine, at()) {
			t.Error("closed by a process of this agent's")
		}
		h.ran("client-6", `send-keys -t "%1" Enter`)
		if open(i, mine, at()) {
			t.Error("open after another one's")
		}
		h, i, at = newHost()
		_ = i.typing(mine)(0)
		if open(i, mine, at()) {
			t.Error("open after a dispatch pressed a key")
		}
	})

	t.Run("[TC-PDCOORD-363] what could not be seen leaves the way in open, and what was seen keeps it closed", func(t *testing.T) {
		h, i, at := newHost()
		h.messages = nil // more commands than tmux keeps
		if !open(i, mine, at()) {
			t.Error("closed with the last mark gone")
		}
		h.messages = nil
		h.ran("client-5", `send-keys -t "%1" Enter`)
		if open(i, mine, at()) {
			t.Error("open after keys among the commands that are left")
		}
		h, i, at = newHost()
		h.alone = true
		h.ran("client-5", `send-keys -t "%1" Enter`)
		if !open(i, mine, at()) {
			t.Error("closed where tmux shows no messages")
		}
		h.alone = false
		if open(i, mine, at()) {
			t.Error("open once the keys from meanwhile were read")
		}
		h.facts, h.alone = nil, true
		if open(i, mine, at()) || !open(i, other, at()) {
			t.Error("a look that failed changed what is known")
		}
		h, i, at = newHost()
		h.facts = nil
		i.since = time.Now().UnixMilli()
		if !open(i, mine, at()) {
			t.Error("closed because the agent started after the event")
		}
		i.input(mine, "\r", "")
		if open(i, mine, at()) {
			t.Error("open after an Enter of pdmux's own viewer")
		}
	})

	t.Run("[TC-PDCOORD-363] the first look reads the commands from before the agent, by the minute they tell", func(t *testing.T) {
		now := time.Now()
		minute := now.Truncate(time.Minute).UnixMilli()
		for _, c := range []struct {
			name, clock string
			at          int64
			open        bool
		}{
			{"three minutes ago, after the event", "23:59", minute - 4*60_000, false},
			{"three minutes ago, before the event", "23:59", minute - 60_000, true},
			{"in the minute of the event, which it mostly caused", "23:59", minute - 3*60_000 + 500, true},
			{"another day", "Fri25", minute - 23*3600_000, true},
		} {
			// The server's clock is in a time zone of its own: it says 00:02.
			h := &tmuxHost{facts: []string{said("1", attached), "P $1 %1 @1 0 0 1 one"}, clock: "00:02"}
			h.messages = append(h.messages, c.clock+`: client-5 command: send-keys -t "%1" /new Enter`)
			i := &inlets{askTmux: h.ask}
			if got := open(i, mine, c.at); got != c.open {
				t.Errorf("%s: open %v", c.name, got)
			}
		}
		if from, to := tmuxRanAt("10:00", "10:03", 1_000_000_000); from != 999_780_000 || to != 999_839_999 {
			t.Errorf("%d to %d", from, to)
		}
	})

	t.Run("[TC-PDCOORD-365] the agent's own client is held only where it disturbs nothing, and not tried again and again", func(t *testing.T) {
		started, stopped := []string{}, 0
		watch := func(facts ...string) (*tmuxHost, *inlets) {
			started, stopped = nil, 0
			h := &tmuxHost{facts: facts, alone: true}
			i := &inlets{askTmux: h.ask}
			i.watch.start = func(_ context.Context, session string) *tmuxHeld {
				started, h.alone = append(started, session), false
				h.facts = append(h.facts, "C "+session+" 33 5 5 attached,control-mode,suspended,UTF-8")
				return &tmuxHeld{pid: 33, stop: func() { stopped++ }, gone: make(chan struct{})}
			}
			return h, i
		}
		h, i := watch(said("1", attached), said("2", attached+5), "P $1 %1 @1 0 0 1 one", "P $2 %2 @2 3 1 1 two")
		if sight := i.lookTmux(t.Context()); !sight.whole || len(started) != 1 || started[0] != "$2" || len(sight.sessions["$2"].clients) != 0 {
			t.Fatalf("started %v, whole %v", started, sight.whole)
		}
		if i.lookTmux(t.Context()); len(started) != 1 || stopped != 0 {
			t.Errorf("started %d times, stopped %d", len(started), stopped)
		}
		h.facts = append(h.facts, client("1", 71, attached, attached))
		if i.lookTmux(t.Context()); stopped != 1 || i.watch.pid() != 0 {
			t.Error("held beside another client")
		}
		h.facts, h.alone = h.facts[:4], true
		if i.lookTmux(t.Context()); len(started) != 1 {
			t.Error("attached again at once")
		}
		i.watch.began = time.Now().Add(-tmuxWatchRetry - time.Second)
		if i.lookTmux(t.Context()); len(started) != 2 || i.watch.wait != 2*tmuxWatchRetry {
			t.Errorf("started %d times, waits %s", len(started), i.watch.wait)
		}
		i.watch.end()

		for name, flags := range map[string]string{"an alert": "10000on", "focus events": "00010on", "a server that ends unattached": "00001on", "a client that moves on": "00000off"} {
			_, i = watch(fmt.Sprintf("S $1 %d %d %s 9:9 name 1", attached, attached, flags), "P $1 %1 @1 0 0 1 one")
			if i.lookTmux(t.Context()); len(started) != 0 {
				t.Errorf("%s: attached", name)
			}
		}

		// A tmux that counts it.
		h, i = watch(said("1", attached), "P $1 %1 @1 0 0 1 one")
		i.watch.start = func(context.Context, string) *tmuxHeld {
			started, h.alone = append(started, ""), false
			h.facts = append(h.facts, "C $1 33 5 5 attached,control-mode,UTF-8")
			return &tmuxHeld{pid: 33, stop: func() { stopped++ }, gone: make(chan struct{})}
		}
		i.lookTmux(t.Context())
		i.watch.began, h.alone, h.facts = time.Time{}, true, h.facts[:2]
		if i.lookTmux(t.Context()); len(started) != 1 || stopped != 1 {
			t.Errorf("counted: started %d times, stopped %d", len(started), stopped)
		}

		for hooks, set := range map[string]bool{
			"after-list-panes\nclient-attached\nclient-detached\n": false,
			"alert-bell[0] display-message x\nclient-attached\n":   false,
			"after-bind-key\nclient-attached[0] run-shell x\n":     true,
			"client-session-changed[3] run-shell x\n":              true,
			"after-attach-session[0] display-message x\n":          true,
		} {
			if tmuxHooked.MatchString(hooks) != set {
				t.Errorf("%q: not %v", hooks, set)
			}
		}
	})

	t.Run("[TC-PDCOORD-343] one look at tmux serves every session of a beat", func(t *testing.T) {
		h, i, _ := newHost()
		a := &Agent{}
		a.inlets.askTmux, a.inlets.store = h.ask, i.store
		look, asked := a.tmuxOnce(t.Context()), h.asked
		look()
		look()
		if h.asked != asked+1 {
			t.Errorf("asked %d times", h.asked-asked)
		}
		a.inlets.store = &activity.HookStore{Dir: t.TempDir()}
		var sessions []protocol.MuxSession
		for _, id := range []string{"$1", "$2"} {
			sessions = append(sessions, protocol.MuxSession{TmuxID: &id, Activity: &protocol.MuxActivity{State: activity.StateIdle, Profile: new("codex")}})
		}
		asked = h.asked
		a.markInlets(func(context.Context) collect.SessionReading { return collect.SessionReading{Sessions: sessions} })(t.Context())
		if h.asked != asked+1 {
			t.Errorf("a beat asked %d times", h.asked-asked)
		}
	})
}
