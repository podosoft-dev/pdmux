package cli

import (
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const valueID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

// contractTakes is the agent's own check of a request, the one a value met before the
// command looked at it (`askServer` in internal/agent).
func contractTakes(request local.Request) bool {
	_, err := protocol.EncodeUpstream(&protocol.LocalFrame{Local: protocol.AgentLocalRequest{
		RequestID: valueID, Op: request.Op, Session: *session3(),
		ClaimSet: request.ClaimSet, ClaimCheck: request.ClaimCheck, ClaimRelease: request.ClaimRelease,
		NoteAck: request.NoteAck, NoteSend: request.NoteSend, NoteTargets: request.NoteTargets,
		GrantCheck: request.GrantCheck,
	}})
	return err == nil
}

func noteRequest(to protocol.LocalNoteTarget, text string) local.Request {
	return local.Request{Op: "noteSend", NoteSend: &protocol.LocalNoteSend{To: to, Text: text}}
}

// mustRefuse checks a value the command may not send: not asked, exit 2, and one line on
// stderr that is the whole answer. The contract must refuse the same value, or the command
// is stricter than what worked before it.
func mustRefuse(t *testing.T, name string, run claimRun, want string, request local.Request) {
	t.Helper()
	if contractTakes(request) {
		t.Errorf("%s: the contract takes this value", name)
	}
	if run.code != claimExitUsage || len(run.asked) != 0 || run.stdout != "" || run.stderr != want+"\n" {
		t.Errorf("%s: exit %d, asked %d, stdout %q, stderr %q, want %q", name, run.code, len(run.asked), run.stdout, run.stderr, want)
	}
}

// mustSend checks a value that worked before: asked once, and what was asked is a request
// the contract takes.
func mustSend(t *testing.T, name string, run claimRun) bool {
	t.Helper()
	if run.code != claimExitOK || len(run.asked) != 1 {
		t.Errorf("%s: exit %d, asked %d, stderr %q", name, run.code, len(run.asked), run.stderr)
		return false
	}
	if !contractTakes(run.asked[0]) {
		t.Errorf("%s: the contract refuses what was sent", name)
	}
	return true
}

func TestNoteValues(t *testing.T) {
	sent := answered(local.Response{Code: "ok", Session: session3(), NoteSend: &protocol.LocalNoteSendResult{ID: valueID}})
	native, tmux, three := "native", "tmux", "$3"

	t.Run("[TC-PDCOORD-148] refuses a --to that cannot be an id in one line that says what it takes", func(t *testing.T) {
		const want = "pdmux-agent note send: --to takes <name>@<host>, a tmux id ($3) or a native session id (a UUID)"
		for _, to := range []string{
			"w4", "my session", "$", "$w4", "$-1", "$12345678901234567", "$3 ", " $3", "$3\n", "3",
			valueID + " ", valueID + "\n", " " + valueID, "{" + valueID + "}", "urn:uuid:" + valueID,
			strings.ReplaceAll(valueID, "-", ""), "g" + valueID[1:], valueID[1:], "\x1b[2J",
		} {
			target := protocol.LocalNoteTarget{Backend: &native, SessionID: &to}
			if strings.HasPrefix(to, "$") {
				target = protocol.LocalNoteTarget{Backend: &tmux, TmuxID: &to}
			}
			mustRefuse(t, to, runNote(t, "", sent, "send", "--to", to, "x"), want, noteRequest(target, "x"))
		}
	})

	t.Run("[TC-PDCOORD-154] asks for a name with its host, and refuses one no request can carry", func(t *testing.T) {
		for _, c := range []struct {
			name, host string
			taken      bool
		}{
			{"w4", "build-01", true}, {"my session", "build 01", true}, {"a@b", "build-01", true}, {"$w4", "build-01", true},
			{strings.Repeat("😀", 255), strings.Repeat("é", 255), true},
			{strings.Repeat("😀", 256), "build-01", false}, {"w4", strings.Repeat("é", 256), false},
		} {
			run := runNote(t, "", sent, "send", "--to", c.name+"@"+c.host, "x")
			request := local.Request{Op: "noteTargets", NoteTargets: &protocol.LocalNoteTargets{Name: &c.name, HostLabel: &c.host}}
			if !c.taken {
				mustRefuse(t, "long name", run, "pdmux-agent note send: --to <name>@<host> takes names of at most 255 characters each", request)
				continue
			}
			if len(run.asked) == 0 || run.asked[0].NoteTargets == nil || *run.asked[0].NoteTargets.Name != c.name || *run.asked[0].NoteTargets.HostLabel != c.host {
				t.Errorf("%.20s@%.20s was not asked about: exit %d, %s", c.name, c.host, run.code, run.stderr)
			}
			if !contractTakes(request) {
				t.Errorf("%.20s@%.20s: the contract refuses what was asked", c.name, c.host)
			}
		}
	})

	t.Run("[TC-PDCOORD-149] refuses a --host, a --claim and a note id that is no UUID, and too many ids, and says which", func(t *testing.T) {
		for _, id := range []string{"build-01", "$3", valueID + "\n", valueID[1:]} {
			mustRefuse(t, "host "+id, runNote(t, "", sent, "send", "--to", "$3", "--host", id, "x"),
				"pdmux-agent note send: --host takes a host id (a UUID); with names, write --to <name>@<host>",
				noteRequest(protocol.LocalNoteTarget{Backend: &tmux, TmuxID: &three, HostID: &id}, "x"))
			mustRefuse(t, "claim "+id, runNote(t, "", sent, "send", "--claim", id, "x"),
				"pdmux-agent note send: --claim takes a claim id (a UUID)",
				noteRequest(protocol.LocalNoteTarget{ClaimID: &id}, "x"))
			ids := []string{valueID, id, valueID}
			mustRefuse(t, "ack "+id, runNote(t, "", notesAnswer(), append([]string{"ack"}, ids...)...),
				"pdmux-agent note ack: id 2 of 3 is not a note id (a UUID)",
				local.Request{Op: "noteAck", NoteAck: &protocol.LocalNoteAck{IDs: ids}})
		}
		ids := slices.Repeat([]string{valueID}, 21)
		mustRefuse(t, "21 ids", runNote(t, "", notesAnswer(), append([]string{"ack"}, ids...)...),
			"pdmux-agent note ack: ack takes at most 20 ids at once",
			local.Request{Op: "noteAck", NoteAck: &protocol.LocalNoteAck{IDs: ids}})
	})

	t.Run("[TC-PDCOORD-150] refuses a text no request can carry, from an argument or stdin, with the server's limit and none of the text", func(t *testing.T) {
		const want = "pdmux-agent note send: the text is too long: a note is at most 1000 characters and 20 lines"
		for _, character := range []string{"a", "é", "😀"} {
			text := strings.Repeat(character, 2001)
			request := noteRequest(protocol.LocalNoteTarget{Backend: &tmux, TmuxID: &three}, text)
			mustRefuse(t, "argument "+character, runNote(t, "", sent, "send", "--to", "$3", text), want, request)
			mustRefuse(t, "stdin "+character, runNote(t, text, sent, "send", "--to", "$3", "-"), want, request)
		}
	})

	t.Run("[TC-PDCOORD-151] sends every target, id and text that worked before, as it was given", func(t *testing.T) {
		for _, id := range []string{
			valueID, strings.ToUpper(valueID), "00000000-0000-0000-0000-000000000000",
			"ffffffff-ffff-ffff-ffff-ffffffffffff", "12345678-1234-f234-1234-123456789abc",
		} {
			run := runNote(t, "", sent, "send", "--to", id, "--host", id, "x")
			if mustSend(t, "to "+id, run) && (*run.asked[0].NoteSend.To.SessionID != id || *run.asked[0].NoteSend.To.HostID != id) {
				t.Errorf("%s: sent %+v", id, run.asked[0].NoteSend.To)
			}
			run = runNote(t, "", sent, "send", "--claim", id, "x")
			if mustSend(t, "claim "+id, run) && *run.asked[0].NoteSend.To.ClaimID != id {
				t.Errorf("%s: sent %+v", id, run.asked[0].NoteSend.To)
			}
		}
		for _, id := range []string{"$0", "$03", "$1234567890123456"} {
			run := runNote(t, "", sent, "send", "--to", id, "--host", "", "x")
			if mustSend(t, "to "+id, run) && *run.asked[0].NoteSend.To.TmuxID != id {
				t.Errorf("%s: sent %+v", id, run.asked[0].NoteSend.To)
			}
		}
		mustSend(t, "20 ids", runNote(t, "", notesAnswer(), append([]string{"ack"}, slices.Repeat([]string{valueID}, 20)...)...))
		// From 1001 characters on the server decides, once it has cleaned the text.
		for _, text := range []string{strings.Repeat("a", 1001), strings.Repeat("a", 2000), strings.Repeat("😀", 2000), "a" + strings.Repeat("\n", 1999)} {
			for name, run := range map[string]claimRun{
				"argument": runNote(t, "", sent, "send", "--to", "$3", text),
				"stdin":    runNote(t, text, sent, "send", "--to", "$3", "-"),
			} {
				if mustSend(t, name, run) && run.asked[0].NoteSend.Text != text {
					t.Errorf("%s: the text changed on the way", name)
				}
			}
		}
	})
}

func TestClaimValues(t *testing.T) {
	set := func(change func(*protocol.LocalClaimSet)) (local.Request, []string) {
		input := protocol.LocalClaimSet{Repo: "org/app", Stage: "plan", Paths: []string{}}
		change(&input)
		argv := []string{"set", "--repo", input.Repo, "--stage", input.Stage}
		if input.Issue != nil {
			argv = append(argv, "--issue", *input.Issue)
		}
		if input.Branch != nil {
			argv = append(argv, "--branch", *input.Branch)
		}
		if input.TTLSec != nil {
			argv = append(argv, "--ttl", strconv.Itoa(*input.TTLSec))
		}
		for _, path := range input.Paths {
			argv = append(argv, "--path", path)
		}
		return local.Request{Op: "claimSet", ClaimSet: &input}, argv
	}
	claimed := answered(local.Response{Code: "ok", Session: session3(), ClaimSet: &protocol.LocalClaimSetResult{}})

	t.Run("[TC-PDCOORD-152] refuses a claim value outside the contract in one line that names the option and its bounds", func(t *testing.T) {
		long := func(n int) *string { text := strings.Repeat("😀", n); return &text }
		seconds := func(n int) *int { return &n }
		for _, c := range []struct {
			change func(*protocol.LocalClaimSet)
			want   string
		}{
			{func(s *protocol.LocalClaimSet) { s.Repo = *long(201) }, "--repo takes at most 200 characters"},
			{func(s *protocol.LocalClaimSet) { s.Stage = *long(33) }, "--stage takes plan, implement, review or merge"},
			{func(s *protocol.LocalClaimSet) { s.Issue = long(201) }, "--issue takes at most 200 characters"},
			{func(s *protocol.LocalClaimSet) { s.Branch = long(201) }, "--branch takes at most 200 characters"},
			{func(s *protocol.LocalClaimSet) { s.TTLSec = seconds(59) }, "--ttl takes 60 to 604800 seconds"},
			{func(s *protocol.LocalClaimSet) { s.TTLSec = seconds(604_801) }, "--ttl takes 60 to 604800 seconds"},
			{func(s *protocol.LocalClaimSet) { s.TTLSec = seconds(-1) }, "--ttl takes 60 to 604800 seconds"},
			{func(s *protocol.LocalClaimSet) { s.Paths = []string{"src/**", *long(301)} }, "--path takes a pattern of 1 to 300 characters"},
			{func(s *protocol.LocalClaimSet) { s.Paths = []string{"src/**", ""} }, "--path takes a pattern of 1 to 300 characters"},
			{func(s *protocol.LocalClaimSet) { s.Paths = slices.Repeat([]string{"src/**"}, 51) }, "--path can be given at most 50 times"},
		} {
			request, argv := set(c.change)
			mustRefuse(t, c.want, runClaim(t, claimed, argv...), "pdmux-agent claim set: "+c.want, request)
		}
		// The other two actions take some of the same values.
		repo := *long(201)
		mustRefuse(t, "check --path", runClaim(t, claimed, "check", "--repo", "org/app", "--path", ""),
			"pdmux-agent claim check: --path takes a pattern of 1 to 300 characters",
			local.Request{Op: "claimCheck", ClaimCheck: &protocol.LocalClaimCheck{Repo: "org/app", Paths: []string{""}}})
		mustRefuse(t, "release --repo", runClaim(t, claimed, "release", "--repo", repo),
			"pdmux-agent claim release: --repo takes at most 200 characters",
			local.Request{Op: "claimRelease", ClaimRelease: &protocol.LocalClaimRelease{Repo: repo}})
	})

	t.Run("[TC-PDCOORD-153] sends every claim value that worked before: each bound itself, and a stage the server decides", func(t *testing.T) {
		long := func(n int) *string { text := strings.Repeat("😀", n); return &text }
		shortest, longest := 60, 604_800
		for name, change := range map[string]func(*protocol.LocalClaimSet){
			"shortest": func(s *protocol.LocalClaimSet) { s.Repo, s.TTLSec, s.Paths = "r", &shortest, []string{"a"} },
			"longest": func(s *protocol.LocalClaimSet) {
				s.Repo, s.Stage, s.Issue, s.Branch, s.TTLSec = *long(200), *long(32), long(200), long(200), &longest
				s.Paths = slices.Repeat([]string{*long(300)}, 50)
			},
			"a stage nobody knows": func(s *protocol.LocalClaimSet) { s.Stage = "doing" },
		} {
			request, argv := set(change)
			run := runClaim(t, claimed, argv...)
			if !mustSend(t, name, run) {
				continue
			}
			got, want := run.asked[0].ClaimSet, request.ClaimSet
			if got.Repo != want.Repo || got.Stage != want.Stage || !slices.Equal(got.Paths, want.Paths) {
				t.Errorf("%s: sent %+v", name, got)
			}
		}
		// An option given empty is one that was not given, as before.
		mustSend(t, "empty options", runClaim(t, claimed, "set", "--repo", "org/app", "--stage", "plan", "--issue", "", "--branch", "", "--ttl", "0"))
	})
}

func TestLeaseValues(t *testing.T) {
	const want = "pdmux-agent lease can: a grant's name is 1 to 32 lowercase letters, digits and hyphens, starting with a letter (push-main)\n"
	grantAnswer := func(held bool) func(local.Request) (local.Response, error) {
		return answered(local.Response{Code: "ok", Session: session3(), GrantCheck: &protocol.LocalGrantCheckResult{Held: held}})
	}
	takes := func(grant string) bool {
		return contractTakes(local.Request{Op: "grantCheck", GrantCheck: &protocol.LocalGrantCheck{Grant: grant}})
	}
	refused := func(t *testing.T, name string, run claimRun) {
		t.Helper()
		if run.code != 4 || len(run.asked) != 0 || run.stdout != "" || run.stderr != want {
			t.Errorf("%s: exit %d, asked %d, stdout %q, stderr %q", name, run.code, len(run.asked), run.stdout, run.stderr)
		}
	}

	t.Run("[TC-PDCOORD-155] refuses a name that cannot be a grant in one line that says which names are accepted", func(t *testing.T) {
		for _, grant := range []string{
			"Deploy", "pushMain", "DEPLOY", "", "1deploy", "_deploy", "-deploy", "push_main", "push.main", "push main",
			" deploy", "deploy ", "\ndeploy", "deploy\n", "déploy", "d\u0435ploy", "\x1b[2J", strings.Repeat("a", 33),
		} {
			if takes(grant) {
				t.Errorf("%q: the contract takes this name", grant)
			}
			refused(t, strconv.Quote(grant), runLease(t, grantAnswer(true), "can", "--", grant))
		}
	})

	t.Run("[TC-PDCOORD-156] asks once about every name that worked before, as it was given", func(t *testing.T) {
		for _, grant := range []string{"a", "z", "deploy", "push-main", "v2", "a0-9", "a-", "a--b", strings.Repeat("a", 32), "z" + strings.Repeat("9", 31)} {
			if !takes(grant) {
				t.Errorf("%s: the contract refuses this name", grant)
			}
			for held, code := range map[bool]int{true: 0, false: 1} {
				run := runLease(t, grantAnswer(held), "can", grant)
				if run.code != code || len(run.asked) != 1 || run.asked[0].GrantCheck == nil || run.asked[0].GrantCheck.Grant != grant {
					t.Errorf("%s, held %v: exit %d, asked %+v, stderr %q", grant, held, run.code, run.asked, run.stderr)
				}
			}
		}
	})

	t.Run("[TC-PDCOORD-157] answers a bad name with 4 whatever the agent would say and whatever options are given", func(t *testing.T) {
		unreachable := func(local.Request) (local.Response, error) { return local.Response{}, errors.New("no socket") }
		for name, answer := range map[string]func(local.Request) (local.Response, error){
			"held": grantAnswer(true), "not held": grantAnswer(false), "no agent": unreachable,
		} {
			for _, argv := range [][]string{
				{"can", "Deploy"}, {"can", "Deploy", "--json"}, {"can", "--json", "Deploy"}, {"can", "--session", "$3", "Deploy"},
			} {
				refused(t, name+" "+strings.Join(argv, " "), runLease(t, answer, argv...))
			}
		}
		// The number of names is looked at first, and still answered with the usage text.
		for _, argv := range [][]string{{"can"}, {"can", "Deploy", "Push"}, {"can", "deploy", "Push"}} {
			run := runLease(t, grantAnswer(true), argv...)
			if run.code != 4 || len(run.asked) != 0 || !strings.Contains(run.stderr, "name exactly one grant") || !strings.Contains(run.stderr, "Usage:") {
				t.Errorf("%v: exit %d, asked %d, stderr %q", argv, run.code, len(run.asked), run.stderr)
			}
		}
	})
}
