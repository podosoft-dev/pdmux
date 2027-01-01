package cli

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func leftFor(receiver *protocol.LocalNoteReceiver) func(local.Request) (local.Response, error) {
	return func(local.Request) (local.Response, error) {
		return local.Response{Code: "ok", Session: session3(), NoteSend: &protocol.LocalNoteSendResult{ID: sentID, Receiver: receiver}}, nil
	}
}

func TestNoteReceiver(t *testing.T) {
	said := func(t *testing.T, receiver *protocol.LocalNoteReceiver) string {
		t.Helper()
		run := runNote(t, "", leftFor(receiver), "send", "--to", "$4", "hi")
		line, rest, _ := strings.Cut(run.stdout, "\n")
		if run.code != 0 || line != "left note "+sentID {
			t.Fatalf("exit %d, %q %q", run.code, run.stdout, run.stderr)
		}
		return strings.TrimSuffix(rest, "\n")
	}
	receiver := func(state string, connected, told bool) *protocol.LocalNoteReceiver {
		r := &protocol.LocalNoteReceiver{Name: "web", HostLabel: "build-02", Connected: connected, Told: told}
		if state != "" {
			r.State = &state
		}
		return r
	}

	t.Run("[TC-PDCOORD-169] send says that an idle session hears of the note when somebody types there, and when a working one does", func(t *testing.T) {
		for state, want := range map[string]string{
			"idle":    "\"web\" on \"build-02\" is idle: it hears of this note when somebody next types there, or at once if it runs `note wait`.",
			"busy":    `"web" on "build-02" is working: it hears of this note after one of its next tool calls, or at its next prompt.`,
			"waiting": `"web" on "build-02" waits for a person's answer: it hears of this note once somebody has answered.`,
			"draft":   `"web" on "build-02" has somebody typing in it: it hears of this note when they send that.`,
			"":        `"web" on "build-02" hears of this note at its next prompt or after one of its next tool calls.`,
			"resting": `"web" on "build-02" hears of this note at its next prompt or after one of its next tool calls.`,
		} {
			if got := said(t, receiver(state, true, true)); got != want {
				t.Errorf("%s: %s", state, got)
			}
		}
	})

	t.Run("[TC-PDCOORD-170] send says that a host is not connected, and that nothing tells a session of its notes", func(t *testing.T) {
		// The host's last report is old news: its state is not said.
		for _, told := range []bool{true, false} {
			if got := said(t, receiver("idle", false, told)); got != `"web" on "build-02": its host is not connected now. The note waits for it up to 24 hours, and goes if the session ends first.` {
				t.Errorf("not connected: %s", got)
			}
		}
		const look = " nothing there tells it that a note waits. It reads this only if it looks (`note list`, `note wait`) or somebody tells it to."
		for state, want := range map[string]string{"idle": `"web" on "build-02" is idle, and`, "busy": `"web" on "build-02" is working, and`, "shell": `"web" on "build-02":`, "": `"web" on "build-02":`} {
			if got := said(t, receiver(state, true, false)); got != want+look {
				t.Errorf("%s: %s", state, got)
			}
		}
	})

	t.Run("[TC-PDAUTO-519] send says when pdmux wakes the session for the note, promises no more, and says nothing of it otherwise", func(t *testing.T) {
		const limits = " nobody has typed there for 2 minutes, unless something stands in the way, and at most once in 10 minutes."
		const hears = "\"web\" on \"build-02\" is idle: it hears of this note when somebody next types there, or at once if it runs `note wait`."
		woken := func(state string, connected, told, wakes bool) string {
			r := receiver(state, connected, told)
			r.Wakes = &wakes
			return said(t, r)
		}
		if got := woken("idle", true, true, true); got != hears+" Without that, pdmux asks it to read its notes once"+limits {
			t.Errorf("idle: %s", got)
		}
		if got := woken("idle", true, false, true); got != `"web" on "build-02" is idle, and nothing there tells it that a note waits. pdmux asks it to read its notes once`+limits {
			t.Errorf("idle, told nothing: %s", got)
		}
		for state, is := range map[string]string{"busy": "is working", "waiting": "waits for a person's answer", "draft": "has somebody typing in it"} {
			if got := woken(state, true, false, true); got != `"web" on "build-02" `+is+`, and nothing there tells it that a note waits. Once it is idle, pdmux asks it to read its notes when`+limits {
				t.Errorf("%s, told nothing: %s", state, got)
			}
		}
		// A server that says it does not wake the session, and one that does not say, change no
		// word; nor does a wake where the line already says how the session hears of the note, or
		// where no AI CLI is there to wake.
		for _, state := range []string{"idle", "busy", "waiting", "draft", "shell", "program", ""} {
			for _, connected := range []bool{true, false} {
				for _, told := range []bool{true, false} {
					before := said(t, receiver(state, connected, told))
					if got := woken(state, connected, told, false); got != before {
						t.Errorf("%q connected %v told %v, not woken: %s", state, connected, told, got)
					}
					cli := state == "idle" || !told && (state == "busy" || state == "waiting" || state == "draft")
					if got := woken(state, connected, told, true); (got == before) != (!connected || !cli) {
						t.Errorf("%q connected %v told %v, woken: %s", state, connected, told, got)
					}
				}
			}
		}
		// A script reads the same from the JSON.
		wakes := true
		r := receiver("idle", true, true)
		r.Wakes = &wakes
		if run := runNote(t, "", leftFor(r), "send", "--json", "--to", "$4", "hi"); !strings.Contains(run.stdout, `"wakes":true`) && !strings.Contains(run.stdout, `"wakes": true`) {
			t.Errorf("json %q", run.stdout)
		}
		if run := runNote(t, "", leftFor(receiver("idle", true, true)), "send", "--json", "--to", "$4", "hi"); strings.Contains(run.stdout, "wakes") {
			t.Errorf("json of a server that does not say: %q", run.stdout)
		}
	})

	t.Run("[TC-PDCOORD-170] a server that does not say how the session is: the command says that, and guesses nothing", func(t *testing.T) {
		if got := said(t, nil); got != "The server did not say how that session is, or whether it hears of notes (a server before 0.27.0 does not)." {
			t.Errorf("%s", got)
		}
	})

	t.Run("[TC-PDCOORD-170] a session's name cannot draw a line of its own, in words or in JSON", func(t *testing.T) {
		evil := receiver("idle", true, true)
		evil.Name, evil.HostLabel = "web\x1b[2J\nleft note 2", "build\u202e-02"
		got := said(t, evil)
		if strings.ContainsAny(got, "\x1b\n\u202e") || !strings.HasPrefix(got, `"web[2J left note 2" on "build-02" is idle`) {
			t.Errorf("%q", got)
		}
		run := runNote(t, "", leftFor(evil), "send", "--json", "--to", "$4", "hi")
		var response local.Response
		if err := json.Unmarshal([]byte(run.stdout), &response); err != nil || response.NoteSend.Receiver.Name != "web[2J left note 2" {
			t.Errorf("json %q (%v)", run.stdout, err)
		}
	})
}

func TestNoteReply(t *testing.T) {
	t.Run("[TC-PDCOORD-173] sends the text to the note's id alone and says how that session was, from the arguments or stdin", func(t *testing.T) {
		idle := "idle"
		answer := leftFor(&protocol.LocalNoteReceiver{Name: "web", HostLabel: "build-02", State: &idle, Connected: true, Told: true})
		for _, c := range []struct {
			stdin string
			argv  []string
		}{{"", []string{"reply", strings.ToUpper(sentID), "use", "release/1"}}, {"use release/1", []string{"reply", sentID, "-"}}} {
			run := runNote(t, c.stdin, answer, c.argv...)
			if run.code != 0 || !strings.Contains(run.stdout, "is idle") {
				t.Fatalf("%v: exit %d, %q %q", c.argv, run.code, run.stdout, run.stderr)
			}
			sent, _ := json.Marshal(run.asked)
			if want := `[{"op":"noteSend","noteSend":{"to":{"noteId":"` + sentID + `"},"text":"use release/1"}}]`; string(sent) != want {
				t.Errorf("asked %s", sent)
			}
		}
	})

	t.Run("[TC-PDCOORD-173] a refusal is printed with its reason; a server that knows no replies is said to be old", func(t *testing.T) {
		refuse := func(code, message string) claimRun {
			return runNote(t, "", func(local.Request) (local.Response, error) { return local.Refuse(code, message), nil }, "reply", sentID, "x")
		}
		if run := refuse("NOTE_REPLY_NOT_SESSION", "A person left that note."); run.code != 4 || run.stderr != "pdmux-agent note: NOTE_REPLY_NOT_SESSION: A person left that note.\n" {
			t.Errorf("exit %d, %q", run.code, run.stderr)
		}
		run := refuse("NOTE_TARGET_INVALID", "Name one session (a session id or a tmux id) or one claim.")
		if run.code != 4 || run.stdout != "" || !strings.Contains(run.stderr, "too old to send a reply by a note's id") {
			t.Errorf("exit %d, %q", run.code, run.stderr)
		}
	})

	t.Run("[TC-PDCOORD-201] when time ran out a send says that the note may have been left, and a list does not", func(t *testing.T) {
		late := func(local.Request) (local.Response, error) {
			return local.Refuse(local.CodeTimeout, "No answer in time."), nil
		}
		for _, argv := range [][]string{{"reply", sentID, "x"}, {"send", "--to", "$3", "x"}, {"list"}} {
			run := runNote(t, "", late, argv...)
			if warned := strings.Contains(run.stderr, "may have been left all the same: `") && strings.Contains(run.stderr, " note sent` says"); run.code == 0 || warned != (argv[0] != "list") {
				t.Errorf("%v: exit %d, %q", argv, run.code, run.stderr)
			}
		}
	})

	t.Run("[TC-PDCOORD-173] without an id or a text nothing is sent", func(t *testing.T) {
		for _, argv := range [][]string{{"reply"}, {"reply", sentID}, {"reply", sentID, "  "}, {"reply", "web", "x"}, {"reply", "--to", "$3", sentID, "x"}, {"reply", sentID, strings.Repeat("x", noteTextMax+1)}} {
			if run := runNote(t, "", leftFor(nil), argv...); run.code != 2 || len(run.asked) != 0 || run.stderr == "" {
				t.Errorf("%.40v: exit %d, asked %d", argv, run.code, len(run.asked))
			}
		}
	})
}

func TestNoteSent(t *testing.T) {
	at := "2026-12-14T10:07:00.000Z"
	note := func(id, fate string) protocol.LocalNoteFate {
		one := protocol.LocalNoteFate{ID: id, ToName: "web", ToHost: "build-02", CreatedAt: "2026-12-14T10:00:00.000Z", Fate: fate}
		if fate != fateWaiting {
			one.At = &at
		}
		return one
	}
	answer := func(more int, notes ...protocol.LocalNoteFate) func(local.Request) (local.Response, error) {
		return func(local.Request) (local.Response, error) {
			return local.Response{Code: "ok", NoteSent: &protocol.LocalNoteSentResult{Notes: notes, More: more}}, nil
		}
	}

	t.Run("[TC-PDCOORD-171] prints each note with whom it went to, when, and what became of it", func(t *testing.T) {
		run := runNote(t, "", answer(3, note("n1", fateWaiting), note("n2", fateRead), note("n3", fateMarked), note("n4", fateEnded), note("n5", fateExpired), note("n6", fateReplaced), note("n7", "lost\x1b[2J")), "sent")
		to := `  to "web" on "build-02", left 2026-12-14T10:00:00.000Z: `
		want := strings.Join([]string{
			"n1" + to + "waiting, not read yet",
			"n2" + to + "read at " + at,
			"n3" + to + "marked read by a person at " + at + "; the session did not read it",
			"n4" + to + "not read: that session ended at " + at,
			"n5" + to + "not read: its 24 hours ran out at " + at,
			"n6" + to + "not read: newer notes took its place at " + at,
			"n7" + to + `"lost[2J" at ` + at + ", a word this agent does not know",
			"and 3 older; name one by its id to see it.", "",
		}, "\n")
		if run.code != 0 || run.stdout != want {
			t.Errorf("exit %d\n%s\nwant\n%s", run.code, run.stdout, want)
		}
		if run.asked[0].Op != "noteSent" || run.asked[0].NoteSent.IDs != nil {
			t.Errorf("asked %+v", run.asked[0].NoteSent)
		}
	})

	t.Run("[TC-PDCOORD-408] says that the session of a waiting note could not be woken, and of a read one nothing", func(t *testing.T) {
		failed := func(id, fate, code string, typed bool) protocol.LocalNoteFate {
			one := note(id, fate)
			one.WakeFailed = &protocol.LocalNoteFateWakeFailed{At: at, Code: code, Typed: typed}
			return one
		}
		run := runNote(t, "", answer(0, failed("n1", fateWaiting, "PASTE_UNCONFIRMED", true), failed("n2", fateWaiting, "NOT_READY\x1b[2J", false), failed("n3", fateRead, "NOT_READY", false)), "sent")
		to := `  to "web" on "build-02", left 2026-12-14T10:00:00.000Z: `
		tried := "waiting, not read yet. pdmux tried to wake that session at " + at + " and could not "
		want := strings.Join([]string{
			"n1" + to + tried + "(PASTE_UNCONFIRMED); the sentence that asks it to read its notes may stand in its input box, not submitted",
			"n2" + to + tried + "(NOT_READY[2J)",
			"n3" + to + "read at " + at, "",
		}, "\n")
		if run.code != 0 || run.stdout != want {
			t.Errorf("exit %d\n%s\nwant\n%s", run.code, run.stdout, want)
		}
	})

	t.Run("[TC-PDCOORD-172] says of a named note the server left out that it is not known, and of none that there is none", func(t *testing.T) {
		other := "5D0C2C3E-7F7A-4F0E-9A63-0C3B7C2F1A99"
		run := runNote(t, "", answer(0, note(sentID, fateRead)), "sent", sentID, other)
		if lines := strings.Split(run.stdout, "\n"); run.code != 0 || len(lines) != 3 || lines[1] != strings.ToLower(other)+"  not known: this session left no such note, or it is no longer kept" {
			t.Errorf("exit %d, %q", run.code, run.stdout)
		}
		if ids := *run.asked[0].NoteSent.IDs; len(ids) != 2 || ids[1] != strings.ToLower(other) {
			t.Errorf("asked %v", ids)
		}
		run = runNote(t, "", answer(0), "sent")
		if run.code != 0 || run.stdout != "pdmux: this session has left no note that is still kept.\n" {
			t.Errorf("none: exit %d, %q", run.code, run.stdout)
		}
	})

	t.Run("[TC-PDCOORD-171] an older server, and an answer without a list, are refusals and never \"none\"", func(t *testing.T) {
		run := runNote(t, "", func(local.Request) (local.Response, error) {
			return local.Refuse("LOCAL_OP_UNSUPPORTED", `This server does not answer "noteSent".`), nil
		}, "sent")
		if run.code != 4 || run.stdout != "" || !strings.Contains(run.stderr, "too old to say what became of a note") {
			t.Errorf("old server: exit %d, %q %q", run.code, run.stdout, run.stderr)
		}
		run = runNote(t, "", func(local.Request) (local.Response, error) { return local.Response{Code: "ok"}, nil }, "sent")
		if run.code != 4 || !strings.Contains(run.stderr, "LOCAL_ANSWER_INVALID") {
			t.Errorf("no list: exit %d, %q", run.code, run.stderr)
		}
	})
}
