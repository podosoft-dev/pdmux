package cli

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const (
	hostOne = "11111111-1111-4111-8111-111111111111"
	native1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
)

func entry(name, host, session string) protocol.LocalNoteTargetEntry {
	out := protocol.LocalNoteTargetEntry{Name: name, HostLabel: host, HostID: hostOne, Session: protocol.LocalSession{Backend: "native", SessionID: &session}}
	if strings.HasPrefix(session, "$") {
		out.Session = protocol.LocalSession{Backend: "tmux", TmuxID: &session}
	}
	return out
}

func answerWith(response local.Response) LocalAsk {
	return func(context.Context, string, local.Request) (local.Response, error) {
		// As from the socket: the command may change what it got.
		raw, _ := json.Marshal(response)
		var fresh local.Response
		err := json.Unmarshal(raw, &fresh)
		return fresh, err
	}
}

// targetsAnswering answers a lookup with more and entries, and a send with note n9.
func targetsAnswering(more int, entries ...protocol.LocalNoteTargetEntry) func(local.Request) (local.Response, error) {
	return func(request local.Request) (local.Response, error) {
		if request.Op == "noteSend" {
			return local.Response{Code: "ok", NoteSend: &protocol.LocalNoteSendResult{ID: "n9"}}, nil
		}
		return local.Response{Code: "ok", Session: session3(), NoteTargets: &protocol.LocalNoteTargetsResult{Targets: append([]protocol.LocalNoteTargetEntry{}, entries...), More: more}}, nil
	}
}

func TestNoteWho(t *testing.T) {
	t.Run("[TC-PDCOORD-117] prints each session's name, host and address, and marks this one", func(t *testing.T) {
		self := entry("docs", "build-01", "$4")
		self.Self = true
		run := runNote(t, "", targetsAnswering(0, entry("api", "build-01", "$3"), self, entry("日本 agent", "build-02", native1)), "who")
		if run.code != 0 || len(run.asked) != 1 || run.asked[0].Op != "noteTargets" || *run.asked[0].NoteTargets != (protocol.LocalNoteTargets{}) {
			t.Fatalf("exit %d, %q, asked %+v", run.code, run.stderr, run.asked)
		}
		lines := strings.Split(run.stdout, "\n")
		for i, want := range []string{
			"NAME HOST ADDRESS",
			`"api" "build-01" --to '$3' --host ` + hostOne,
			`"docs" "build-01" --to '$4' --host ` + hostOne + " (this session)",
			`"日本 agent" "build-02" --to ` + native1 + " --host " + hostOne,
		} {
			if got := strings.Join(strings.Fields(lines[i]), " "); got != want {
				t.Errorf("line %d: %q, want %q", i, got, want)
			}
		}
		if strings.Contains(run.stdout, "more") {
			t.Errorf("says there are more: %q", run.stdout)
		}
		asJSON := runNote(t, "", targetsAnswering(2, self), "who", "--json")
		var decoded local.Response
		if err := json.Unmarshal([]byte(asJSON.stdout), &decoded); err != nil || asJSON.code != 0 || !decoded.NoteTargets.Targets[0].Self || decoded.NoteTargets.More != 2 {
			t.Errorf("--json: %d, %v, %q", asJSON.code, err, asJSON.stdout)
		}
	})

	t.Run("[TC-PDCOORD-117] a name cannot move the cursor, start a line or look like an address", func(t *testing.T) {
		evil := entry("a\x1b[2J\u202eb\n\"docs\"\t\"build-02\"\t--to '$9' --host x", "h\x1b]0;t\x07\u200b", "$3")
		for _, argv := range [][]string{{"who"}, {"who", "--json"}, {"send", "--to", "a@b", "x"}} {
			run := runNote(t, "", targetsAnswering(0, evil, evil), argv...)
			out := run.stdout + run.stderr
			if strings.ContainsAny(out, "\x1b\x07\u202e\u200b\t") {
				t.Errorf("%v: raw characters in %q", argv, out)
			}
			if argv[0] == "who" && len(argv) == 1 {
				if row := strings.Split(run.stdout, "\n")[1]; !strings.HasPrefix(row, `"a[2Jb \"docs\" \"build-02\" --to '$9' --host x"  "h]0;t"  --to '$3' --host `) {
					t.Errorf("row %q", row)
				}
			}
		}
	})

	t.Run("[TC-PDCOORD-118] says how many more there are, and that nobody is there when nobody is", func(t *testing.T) {
		if run := runNote(t, "", targetsAnswering(22, entry("api", "build-01", "$3")), "who"); run.code != 0 || !strings.Contains(run.stdout, "and 22 more;") {
			t.Errorf("exit %d, %q", run.code, run.stdout)
		}
		if run := runNote(t, "", targetsAnswering(0), "who"); run.code != 0 || run.stdout != "pdmux: no session can be left a note from here.\n" {
			t.Errorf("exit %d, %q", run.code, run.stdout)
		}
	})

	t.Run("[TC-PDCOORD-117] takes no text and no flag of another action", func(t *testing.T) {
		for _, argv := range [][]string{{"who", "api"}, {"who", "--to", "$4"}, {"who", "--all"}, {"who", "--peek"}, {"who", "--host", "h"}, {"who", "--claim", "c"}} {
			if run := runNote(t, "", targetsAnswering(0), argv...); run.code != claimExitUsage || len(run.asked) != 0 {
				t.Errorf("%v: exit %d, asked %d", argv, run.code, len(run.asked))
			}
		}
	})
}

func TestNoteSendByName(t *testing.T) {
	t.Run("[TC-PDCOORD-119] looks the whole name up, split at the last @, and sends to the one address", func(t *testing.T) {
		for _, c := range []struct{ to, name, host, session string }{
			{"docs@build-02", "docs", "build-02", "$4"},
			{"me@work@build 02", "me@work", "build 02", native1},
			{"$3@build-02", "$3", "build-02", "$7"},
		} {
			run := runNote(t, "", targetsAnswering(0, entry(c.name, c.host, c.session)), "send", "--session", "$1", "--to", c.to, "wait", "for me")
			if run.code != 0 || run.stdout != "left note n9\n"+receiverLine(nil)+"\n" || len(run.asked) != 2 {
				t.Fatalf("%s: exit %d, %q %q, asked %d", c.to, run.code, run.stdout, run.stderr, len(run.asked))
			}
			if asked := run.asked[0]; asked.Op != "noteTargets" || *asked.NoteTargets.Name != c.name || *asked.NoteTargets.HostLabel != c.host || asked.Session != "$1" {
				t.Errorf("%s: asked %+v", c.to, asked)
			}
			sent := run.asked[1]
			if sent.Op != "noteSend" || sent.Session != "$1" || sent.NoteSend.Text != "wait for me" || *sent.NoteSend.To.HostID != hostOne || sent.NoteSend.To.ClaimID != nil {
				t.Errorf("%s: sent %+v", c.to, sent)
			}
			if to := sent.NoteSend.To; local.SessionKey(protocol.LocalSession{Backend: *to.Backend, TmuxID: to.TmuxID, SessionID: to.SessionID}) != c.session {
				t.Errorf("%s: sent to %+v", c.to, to)
			}
		}
	})

	t.Run("[TC-PDCOORD-119] two of one name: sends nothing and gives each address with its command", func(t *testing.T) {
		self := entry("api", "build-01", "$5")
		self.Self = true
		run := runNote(t, "", targetsAnswering(0, entry("api", "build-01", "$3"), self), "send", "--to", "api@build-01", "x")
		if run.code != claimExitRefused || len(run.asked) != 1 || run.stdout != "" {
			t.Fatalf("exit %d, asked %d, %q", run.code, len(run.asked), run.stdout)
		}
		for _, want := range []string{
			`NOTE_TARGET_AMBIGUOUS: 2 sessions are "api" on host "build-01"; nothing was sent.`,
			` note send --to '$3' --host ` + hostOne + " '<text>'\n",
			`"api" on "build-01" (this session): `, ` note send --to '$5' --host ` + hostOne + " '<text>'\n",
		} {
			if !strings.Contains(run.stderr, want) {
				t.Errorf("no %q in %q", want, run.stderr)
			}
		}
		// One listed and more behind it is not one session.
		if run := runNote(t, "", targetsAnswering(3, entry("api", "build-01", "$3")), "send", "--to", "api@build-01", "x"); run.code != claimExitRefused || len(run.asked) != 1 || !strings.Contains(run.stderr, "4 sessions are") {
			t.Errorf("exit %d, asked %d, %q", run.code, len(run.asked), run.stderr)
		}
		var decoded local.Response
		asJSON := runNote(t, "", targetsAnswering(0, self, self), "send", "--json", "--to", "api@build-01", "x")
		if err := json.Unmarshal([]byte(asJSON.stdout), &decoded); err != nil || decoded.Code != "NOTE_TARGET_AMBIGUOUS" || len(decoded.NoteTargets.Targets) != 2 {
			t.Errorf("--json: %v, %q", err, asJSON.stdout)
		}
	})

	t.Run("[TC-PDCOORD-119] nobody of that name: says so and names note who", func(t *testing.T) {
		run := runNote(t, "", targetsAnswering(0), "send", "--to", "ap\x1bi@build-01", "x")
		if run.code != claimExitRefused || len(run.asked) != 1 || !strings.Contains(run.stderr, `NOTE_SESSION_NOT_FOUND: No session "api" on host "build-01"`) || !strings.Contains(run.stderr, " note who`") {
			t.Errorf("exit %d, asked %d, %q", run.code, len(run.asked), run.stderr)
		}
	})

	t.Run("[TC-PDCOORD-119] refuses, without asking, half of an address, a host named twice, and no text", func(t *testing.T) {
		for _, argv := range [][]string{{"--to", "@build-01", "x"}, {"--to", "api@", "x"}, {"--to", "api@build-01", "--host", "h", "x"}, {"--to", "api@build-01", "--claim", "c", "x"}, {"--to", "api@build-01", " "}} {
			if run := runNote(t, "", targetsAnswering(0, entry("api", "build-01", "$3")), append([]string{"send"}, argv...)...); run.code != claimExitUsage || len(run.asked) != 0 {
				t.Errorf("%v: exit %d, asked %d", argv, run.code, len(run.asked))
			}
		}
	})
}

func TestNoteSendByAddress(t *testing.T) {
	t.Run("[TC-PDCOORD-120] an id, a host id and a claim go as one request, the same as before, whatever the server knows", func(t *testing.T) {
		old := func(request local.Request) (local.Response, error) {
			if request.Op != "noteSend" {
				return local.Refuse("LOCAL_OP_UNSUPPORTED", `This server does not answer "`+request.Op+`".`), nil
			}
			return local.Response{Code: "ok", NoteSend: &protocol.LocalNoteSendResult{ID: "n9"}}, nil
		}
		for _, c := range []struct {
			argv []string
			want string
		}{
			{[]string{"--to", "$4"}, `{"backend":"tmux","tmuxId":"$4"}`},
			{[]string{"--to", "$4", "--host", hostOne}, `{"backend":"tmux","tmuxId":"$4","hostId":"` + hostOne + `"}`},
			{[]string{"--to", native1, "--host", hostOne}, `{"backend":"native","sessionId":"` + native1 + `","hostId":"` + hostOne + `"}`},
			{[]string{"--claim", hostOne}, `{"claimId":"` + hostOne + `"}`},
		} {
			run := runNote(t, "", old, append(append([]string{"send"}, c.argv...), "x")...)
			if run.code != 0 || len(run.asked) != 1 {
				t.Fatalf("%v: exit %d, asked %d, %q", c.argv, run.code, len(run.asked), run.stderr)
			}
			if raw, _ := json.Marshal(run.asked[0]); string(raw) != `{"op":"noteSend","noteSend":{"to":`+c.want+`,"text":"x"}}` {
				t.Errorf("%v: asked %s", c.argv, raw)
			}
		}
	})

	t.Run("[TC-PDCOORD-120] a server that does not know the question: update it, with the exit code of a refusal", func(t *testing.T) {
		old := answered(local.Refuse("LOCAL_OP_UNSUPPORTED", `This server does not answer "noteTargets".`))
		for _, argv := range [][]string{{"who"}, {"send", "--to", "api@build-01", "x"}} {
			run := runNote(t, "", old, argv...)
			if run.code != claimExitRefused || len(run.asked) != 1 || run.stdout != "" || !strings.Contains(run.stderr, "LOCAL_OP_UNSUPPORTED") || !strings.Contains(run.stderr, "update the pdmux server") {
				t.Errorf("%v: exit %d, %q %q", argv, run.code, run.stdout, run.stderr)
			}
		}
	})

	t.Run("[TC-PDCOORD-120] no answer, another refusal and an answer without the list are never taken for nobody", func(t *testing.T) {
		for _, argv := range [][]string{{"who"}, {"send", "--to", "api@build-01", "x"}} {
			for _, c := range []struct {
				answer func(local.Request) (local.Response, error)
				code   int
				says   string
			}{
				{func(local.Request) (local.Response, error) { return local.Response{}, errors.New("no socket") }, claimExitUnreachable, "no agent answered"},
				{answered(local.Refuse(local.CodeNotConnected, "Not connected.")), claimExitUnreachable, "LOCAL_NOT_CONNECTED: Not connected."},
				{answered(local.Response{Code: "ok"}), claimExitRefused, "LOCAL_ANSWER_INVALID"},
			} {
				run := runNote(t, "", c.answer, argv...)
				if run.code != c.code || len(run.asked) != 1 || run.stdout != "" || !strings.Contains(run.stderr, c.says) {
					t.Errorf("%v, %s: exit %d, %q %q", argv, c.says, run.code, run.stdout, run.stderr)
				}
			}
		}
	})
}
