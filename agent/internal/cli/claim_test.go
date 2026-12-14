package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

type claimRun struct {
	code           int
	stdout, stderr string
	asked          []local.Request
	path           string
}

func runClaim(t *testing.T, answer func(local.Request) (local.Response, error), argv ...string) claimRun {
	t.Helper()
	var stdout, stderr bytes.Buffer
	run := claimRun{}
	deps := Deps{
		Stdout: &stdout, Stderr: &stderr,
		Env: map[string]string{"PDMUX_STATE_DIR": "/run/pdmux-test-state"},
		LocalAsk: func(_ context.Context, path string, request local.Request) (local.Response, error) {
			run.path = path
			run.asked = append(run.asked, request)
			return answer(request)
		},
	}
	run.code = Main(context.Background(), append([]string{"claim"}, argv...), deps)
	run.stdout, run.stderr = stdout.String(), stderr.String()
	return run
}

func answered(response local.Response) func(local.Request) (local.Response, error) {
	return func(local.Request) (local.Response, error) { return response, nil }
}

func session3() *protocol.LocalSession {
	id := "$3"
	return &protocol.LocalSession{Backend: "tmux", TmuxID: &id}
}

func TestClaimCommand(t *testing.T) {
	t.Run("[TC-PDAGENT-188] sends the flags as one request to the agent of this environment, and reads nothing else", func(t *testing.T) {
		claim := protocol.LocalClaim{Repo: "org/app", Paths: []string{"src/**", "docs/*.md"}, Stage: "implement", ExpiresAt: "2026-12-14T10:00:00.000Z"}
		run := runClaim(t, answered(local.Response{Code: "ok", Session: session3(), ClaimSet: &protocol.LocalClaimSetResult{Claim: claim, Created: true}}),
			"set", "--repo", "org/app", "--issue", "#61", "--branch", "feat/x", "--path", "src/**", "--path", "docs/*.md", "--stage", "implement", "--ttl", "600")
		if run.code != 0 {
			t.Fatalf("exit %d: %s", run.code, run.stderr)
		}
		if run.path != filepath.Join("/run/pdmux-test-state", local.SocketName) {
			t.Errorf("asked at %s", run.path)
		}
		request := run.asked[0]
		if request.Op != "claimSet" || request.Session != "" || request.ClaimSet == nil {
			t.Fatalf("request %+v", request)
		}
		got := request.ClaimSet
		if got.Repo != "org/app" || *got.Issue != "#61" || *got.Branch != "feat/x" || got.Stage != "implement" || *got.TTLSec != 600 || strings.Join(got.Paths, ",") != "src/**,docs/*.md" {
			t.Errorf("claimSet %+v", got)
		}
		if !strings.Contains(run.stdout, "claimed org/app for session $3: implement, 2 pattern(s)") {
			t.Errorf("stdout %q", run.stdout)
		}

		check := runClaim(t, answered(local.Response{Code: "ok", ClaimCheck: &protocol.LocalClaimCheckResult{Overlaps: []protocol.LocalClaimOverlap{}}}), "check", "--repo", "org/app", "--session", "$3")
		if check.asked[0].Op != "claimCheck" || check.asked[0].Session != "$3" || check.asked[0].ClaimCheck.Paths == nil {
			t.Errorf("check request %+v", check.asked[0])
		}
		release := runClaim(t, answered(local.Response{Code: "ok", ClaimRelease: &protocol.LocalClaimReleaseResult{Claim: claim}}), "release", "--repo", "org/app")
		if release.code != 0 || release.asked[0].Op != "claimRelease" || release.asked[0].ClaimRelease.Repo != "org/app" {
			t.Errorf("release %d %+v", release.code, release.asked[0])
		}
	})

	t.Run("[TC-PDAGENT-189] exits 0 without an overlap, 1 with one, and prints the answer as JSON on --json", func(t *testing.T) {
		host := "build-01"
		overlap := protocol.LocalClaimOverlap{ClaimID: "c", Stage: "review", Owner: "api", HostLabel: &host, Pairs: []protocol.LocalClaimPair{{Mine: "src/**", Theirs: "src/a.ts"}}}
		none := runClaim(t, answered(local.Response{Code: "ok", ClaimCheck: &protocol.LocalClaimCheckResult{Overlaps: []protocol.LocalClaimOverlap{}}}), "check", "--repo", "org/app", "--path", "src/**")
		if none.code != 0 || strings.TrimSpace(none.stdout) != "no overlap" {
			t.Errorf("no overlap: %d %q", none.code, none.stdout)
		}
		some := runClaim(t, answered(local.Response{Code: "ok", ClaimCheck: &protocol.LocalClaimCheckResult{Overlaps: []protocol.LocalClaimOverlap{overlap}}}), "check", "--repo", "org/app", "--path", "src/**")
		if some.code != 1 || !strings.Contains(some.stdout, "overlaps api on build-01 (review): src/** ~ src/a.ts") {
			t.Errorf("overlap: %d %q", some.code, some.stdout)
		}
		more := runClaim(t, answered(local.Response{Code: "ok", ClaimCheck: &protocol.LocalClaimCheckResult{Overlaps: []protocol.LocalClaimOverlap{}, MoreOverlaps: 3}}), "check", "--repo", "org/app")
		if more.code != 1 {
			t.Errorf("only more overlaps: %d", more.code)
		}
		asJSON := runClaim(t, answered(local.Response{Code: "ok", ClaimCheck: &protocol.LocalClaimCheckResult{Overlaps: []protocol.LocalClaimOverlap{overlap}}}), "check", "--repo", "org/app", "--json")
		var decoded local.Response
		if err := json.Unmarshal([]byte(asJSON.stdout), &decoded); err != nil || asJSON.code != 1 || decoded.ClaimCheck.Overlaps[0].Owner != "api" {
			t.Errorf("--json: %d %v %q", asJSON.code, err, asJSON.stdout)
		}
		// A set that overlaps is still done.
		set := runClaim(t, answered(local.Response{Code: "ok", ClaimSet: &protocol.LocalClaimSetResult{Claim: protocol.LocalClaim{Repo: "org/app", Stage: "plan"}, Overlaps: []protocol.LocalClaimOverlap{overlap}}}), "set", "--repo", "org/app", "--stage", "plan")
		if set.code != 0 || !strings.Contains(set.stdout, "overlaps api") {
			t.Errorf("set with an overlap: %d %q", set.code, set.stdout)
		}
	})

	t.Run("[TC-PDAGENT-291] prints another session's claim without a control character or a character that reorders text, also as JSON", func(t *testing.T) {
		// What an older server, which did not refuse them, could have stored.
		issue, branch, host := "PD-7\x1b]0;owned\x07", "fix/\u202ex", "build\u2066-01"
		overlap := protocol.LocalClaimOverlap{ClaimID: "c", Issue: &issue, Branch: &branch, Stage: "review", Owner: "api\x1b[2J", HostLabel: &host,
			Pairs: []protocol.LocalClaimPair{{Mine: "src/**", Theirs: "src/\u200ba\ufeff.ts"}}}
		answer := local.Response{Code: "ok", ClaimCheck: &protocol.LocalClaimCheckResult{Overlaps: []protocol.LocalClaimOverlap{overlap}}}
		printed := runClaim(t, answered(answer), "check", "--repo", "org/app")
		if !strings.Contains(printed.stdout, "overlaps api[2J on build-01 (PD-7]0;owned, review): src/** ~ src/a.ts") {
			t.Errorf("printed: %q", printed.stdout)
		}
		asJSON := runClaim(t, answered(answer), "check", "--repo", "org/app", "--json")
		set := runClaim(t, answered(local.Response{Code: "ok", ClaimSet: &protocol.LocalClaimSetResult{
			Claim: protocol.LocalClaim{Repo: "org/\u202eapp", Issue: &issue, Stage: "plan", Paths: []string{"src/\u009b**"}}, Overlaps: []protocol.LocalClaimOverlap{overlap}}}), "set", "--repo", "org/app", "--stage", "plan", "--json")
		refused := runClaim(t, answered(local.Response{Code: "CLAIM_REPO_INVALID", Message: "bad \x1b[31mname"}), "check", "--repo", "org/app")
		if !strings.Contains(refused.stderr, "bad [31mname") || strings.Contains(refused.stderr, "\x1b") {
			t.Errorf("refusal: %q", refused.stderr)
		}
		// The escapes JSON writes for controls are no way around it: the decoded text is clean as well.
		var decoded local.Response
		if err := json.Unmarshal([]byte(set.stdout), &decoded); err != nil || decoded.ClaimSet.Claim.Repo != "org/app" || *decoded.ClaimSet.Claim.Issue != "PD-7]0;owned" || decoded.ClaimSet.Claim.Paths[0] != "src/**" {
			t.Errorf("--json decoded: %v %+v", err, decoded.ClaimSet)
		}
		if !strings.Contains(asJSON.stdout, `"owner": "api[2J"`) || !strings.Contains(asJSON.stdout, `"theirs": "src/a.ts"`) || !strings.Contains(asJSON.stdout, `"hostLabel": "build-01"`) {
			t.Errorf("--json: %s", asJSON.stdout)
		}
	})

	t.Run("[TC-PDAGENT-291] prints each of the server's cases, in every field of a claim, as the server cleans it", func(t *testing.T) {
		var overlaps []protocol.LocalClaimOverlap
		var cases []unsafeTextCase
		for _, c := range readUnsafeTextCases(t).Cases {
			// A claim's names are one line: a tab or a line feed becomes a space, which the note's rule leaves alone.
			if strings.ContainsAny(c.Input, "\t\n") {
				continue
			}
			text := c.Input
			cases = append(cases, c)
			overlaps = append(overlaps, protocol.LocalClaimOverlap{ClaimID: c.Name, Issue: &text, Branch: &text, Stage: text, Owner: text, HostLabel: &text,
				Pairs: []protocol.LocalClaimPair{{Mine: text, Theirs: text}}})
		}
		answer := local.Response{Code: "ok", ClaimCheck: &protocol.LocalClaimCheckResult{Overlaps: overlaps}}
		var decoded local.Response
		if err := json.Unmarshal([]byte(runClaim(t, answered(answer), "check", "--repo", "org/app", "--json").stdout), &decoded); err != nil || decoded.ClaimCheck == nil {
			t.Fatalf("--json: %v", err)
		}
		for i, c := range cases {
			got := decoded.ClaimCheck.Overlaps[i]
			for field, value := range map[string]string{"owner": got.Owner, "stage": got.Stage, "issue": *got.Issue, "branch": *got.Branch, "host": *got.HostLabel,
				"mine": got.Pairs[0].Mine, "theirs": got.Pairs[0].Theirs} {
				if value != c.Cleaned {
					t.Errorf("%s, %s: printed %+q, want %+q", c.Name, field, value, c.Cleaned)
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-190] exits 2 on bad arguments without asking, 3 when the agent cannot be reached, 4 on a refusal with its code", func(t *testing.T) {
		never := func(local.Request) (local.Response, error) {
			t.Error("asked the agent on bad arguments")
			return local.Response{}, nil
		}
		for _, argv := range [][]string{
			{}, {"grab"}, {"set", "--stage", "plan"}, {"set", "--repo", "org/app"}, {"check", "--repo", "org/app", "--stage", "plan"},
			{"release", "--repo", "org/app", "--path", "src/**"}, {"check", "--repo", "org/app", "extra"}, {"set", "--repo", "org/app", "--stage", "plan", "--ttl", "soon"},
		} {
			if run := runClaim(t, never, argv...); run.code != 2 {
				t.Errorf("%v: exit %d", argv, run.code)
			}
		}

		unreachable := runClaim(t, func(local.Request) (local.Response, error) {
			return local.Response{}, fmt.Errorf("%w: connect: no such file", local.ErrUnreachable)
		}, "check", "--repo", "org/app")
		if unreachable.code != 3 || !strings.Contains(unreachable.stderr, "no agent answered") {
			t.Errorf("unreachable: %d %q", unreachable.code, unreachable.stderr)
		}
		for code, want := range map[string]int{
			local.CodeNotConnected: 3, local.CodeBusy: 3, local.CodeTimeout: 3,
			local.CodeRequestInvalid: 2, local.CodeRequestTooLarge: 2,
			local.CodeNotInSession: 4, local.CodeSessionMismatch: 4, local.CodePeerRefused: 4, local.CodeServerUnsupported: 4,
			"CLAIM_LIMIT_REACHED": 4, "LOCAL_RATE_LIMITED": 4,
		} {
			run := runClaim(t, answered(local.Refuse(code, "because")), "check", "--repo", "org/app")
			if run.code != want || !strings.Contains(run.stderr, "pdmux-agent claim: "+code+": because") {
				t.Errorf("%s: exit %d, stderr %q", code, run.code, run.stderr)
			}
		}
	})
}

func runLease(t *testing.T, answer func(local.Request) (local.Response, error), argv ...string) claimRun {
	t.Helper()
	var stdout, stderr bytes.Buffer
	run := claimRun{}
	deps := Deps{
		Stdout: &stdout, Stderr: &stderr,
		Env: map[string]string{"PDMUX_STATE_DIR": "/run/pdmux-test-state"},
		LocalAsk: func(_ context.Context, path string, request local.Request) (local.Response, error) {
			run.path = path
			run.asked = append(run.asked, request)
			return answer(request)
		},
	}
	run.code = Main(context.Background(), append([]string{"lease"}, argv...), deps)
	run.stdout, run.stderr = stdout.String(), stderr.String()
	return run
}

func TestLeaseCanCommand(t *testing.T) {
	held := func(yes bool) func(local.Request) (local.Response, error) {
		return answered(local.Response{Code: "ok", Session: session3(), GrantCheck: &protocol.LocalGrantCheckResult{Held: yes}})
	}

	t.Run("[TC-PDAGENT-204] exits 0 only when the server says held, and asks once per call", func(t *testing.T) {
		run := runLease(t, held(true), "can", "push-main")
		if run.code != 0 || !strings.Contains(run.stdout, "held: push-main on session $3") {
			t.Fatalf("held: exit %d, %q %q", run.code, run.stdout, run.stderr)
		}
		if len(run.asked) != 1 || run.asked[0].Op != "grantCheck" || run.asked[0].GrantCheck == nil || run.asked[0].GrantCheck.Grant != "push-main" || run.asked[0].Session != "" {
			t.Errorf("asked %+v", run.asked)
		}
		if run.path != filepath.Join("/run/pdmux-test-state", local.SocketName) {
			t.Errorf("asked at %s", run.path)
		}
		if run := runLease(t, held(false), "can", "push-main"); run.code != 1 || !strings.HasPrefix(run.stdout, "not held: push-main") {
			t.Errorf("not held: exit %d, %q", run.code, run.stdout)
		}
		// An "ok" without a result is not a yes.
		if run := runLease(t, answered(local.Response{Code: "ok"}), "can", "push-main"); run.code != 4 {
			t.Errorf("ok without a result: exit %d", run.code)
		}
	})

	t.Run("[TC-PDAGENT-205] 3 when the agent or its server cannot be reached, 4 for every other refusal and bad arguments", func(t *testing.T) {
		if run := runLease(t, func(local.Request) (local.Response, error) { return local.Response{}, fmt.Errorf("no socket") }, "can", "push-main"); run.code != 3 || !strings.Contains(run.stderr, "no agent answered") {
			t.Errorf("no agent: exit %d, %q", run.code, run.stderr)
		}
		for code, want := range map[string]int{
			local.CodeNotConnected:      3,
			local.CodeBusy:              3,
			local.CodeTimeout:           3,
			local.CodeRequestTimeout:    3,
			local.CodeServerUnsupported: 4,
			local.CodeNotInSession:      4,
			local.CodeSessionMismatch:   4,
			local.CodeRequestInvalid:    4,
			"LOCAL_OP_UNKNOWN":          4,
		} {
			run := runLease(t, answered(local.Refuse(code, "why")), "can", "push-main")
			if run.code != want || !strings.Contains(run.stderr, code+": why") {
				t.Errorf("%s: exit %d, want %d (%q)", code, run.code, want, run.stderr)
			}
		}
		for _, argv := range [][]string{{}, {"grant", "x"}, {"can"}, {"can", "a", "b"}, {"can", "--nope", "x"}} {
			run := runLease(t, held(true), argv...)
			if run.code != 4 || len(run.asked) != 0 {
				t.Errorf("%v: exit %d, asked %d times", argv, run.code, len(run.asked))
			}
		}
	})

	t.Run("[TC-PDAGENT-205] --session and --json go with the question; the JSON is the agent's answer", func(t *testing.T) {
		run := runLease(t, held(true), "can", "--session", "$3", "push-main", "--json")
		if run.code != 0 || len(run.asked) != 1 || run.asked[0].Session != "$3" {
			t.Fatalf("exit %d, asked %+v", run.code, run.asked)
		}
		var parsed local.Response
		if err := json.Unmarshal([]byte(run.stdout), &parsed); err != nil || parsed.GrantCheck == nil || !parsed.GrantCheck.Held {
			t.Errorf("json %q (%v)", run.stdout, err)
		}
	})
}
