//go:build !windows

package agent

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/check"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

func TestDispatchMarksThePrompt(t *testing.T) {
	// marking records the marks among the writes, so the order shows.
	marking := func(session *scripted) dispatcher {
		d := quick()
		d.mark = func(key, profile string) {
			session.mu.Lock()
			defer session.mu.Unlock()
			session.writes = append(session.writes, "mark:"+key+":"+profile)
		}
		return d
	}
	keyed := func(look dispatchLook) dispatchLook { look.key = "n-s"; return look }

	t.Run("[TC-PDAGENT-218] a prompt is marked in the tool record before its first byte", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{keyed(at(activity.StateIdle, "claude")), keyed(at(activity.StateDraft, "claude")), keyed(at(activity.StateBusy, "claude"))}}
		if _, err := marking(session).send(context.Background(), session, "run the tests", true); err != nil {
			t.Fatal(err)
		}
		if got := strings.Join(session.writes, "|"); got != "mark:n-s:claude|run the tests|\r" {
			t.Fatalf("writes = %q", got)
		}
	})

	t.Run("[TC-PDAGENT-218] an answer's keys are marked before the first key, a start before its command line", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{keyed(at(activity.StateWaiting, "claude")), keyed(at(activity.StateBusy, "claude"))}}
		if _, err := marking(session).keys(context.Background(), session, []string{"enter"}, "", false, "claude"); err != nil {
			t.Fatal(err)
		}
		if got := strings.Join(session.writes, "|"); got != "mark:n-s:claude|key:enter" {
			t.Fatalf("keys writes = %q", got)
		}
		started := &scripted{looks: []dispatchLook{keyed(at(activity.StateShell, "")), keyed(at(activity.StateIdle, "claude"))}}
		marking(started).start(context.Background(), started, "claude", "", "", "", "", startConsent{})
		if len(started.writes) < 2 || started.writes[0] != "mark:n-s:claude" || strings.HasPrefix(started.writes[1], "mark:") {
			t.Fatalf("start writes = %q", started.writes)
		}
	})

	t.Run("[TC-PDAGENT-218] nothing is marked where nothing is written", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{keyed(at(activity.StateBusy, "claude"))}}
		marking(session).send(context.Background(), session, "x", true)
		if len(session.writes) != 0 {
			t.Fatalf("a refused prompt left %q", session.writes)
		}
	})
}

func TestSessionChecker(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "activity")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	records := activity.ToolRecord{Dir: dir}
	now := time.Now()
	folder := t.TempDir()
	// Two panes of $4: %1 is active, %2 got the prompt and the person moved on.
	server := strconv.Itoa(os.Getpid())
	panes := "$4\t%1\t1\t1\t/tmp/sock\t/nowhere\t" + server + "\n$4\t%2\t0\t1\t/tmp/sock\t" + folder + "\t" + server + "\n"
	tmux := func(_ context.Context, args ...string) sys.Result {
		if len(args) > 3 && args[0] == "list-panes" && args[3] == "$4" {
			return sys.Result{Stdout: panes}
		}
		return sys.Result{Code: 1, Stderr: "can't find session: $9\n"}
	}
	var gitIn []string
	checker := sessionChecker{records: records, tmux: tmux, now: func() time.Time { return now }, newGit: func(dir string) *check.Git {
		gitIn = append(gitIn, dir)
		return check.NewGit(dir)
	}}
	since := "0d2f4b6a-8c1e-4f3a-9b7d-5e6f7a8b9c0d"
	for _, line := range []activity.ToolLine{
		{Kind: activity.LineMark, Dispatch: since, Profile: "claude"},
		{Kind: activity.LineStart, ID: "a", Tool: "Bash", Command: "git push origin main"},
		{Kind: activity.LineEnd, ID: "a"},
	} {
		line.At = now.UnixMilli()
		if err := records.Append(activity.TmuxKey("/tmp/sock", activity.ServerIdentity(os.Getpid()), "%2"), line, now); err != nil {
			t.Fatal(err)
		}
	}
	tool, command, tmuxID := "Bash", `git\s+push`, "$4"
	request := protocol.SessionCheck{CommandID: "6f0b8c1e-2a1d-4c3b-9e8f-0a1b2c3d4e5f", Backend: "tmux", TmuxID: &tmuxID, Since: &since, TimeoutMs: 10_000, Rules: []protocol.SessionCheckRule{
		{ID: "push", Kind: "didNot", Tool: &tool, Command: &command},
		{ID: "clean", Kind: "git", Test: stringPointer("clean")},
	}}

	t.Run("[TC-PDAGENT-219] the pane that got the prompt is read, and git runs in its folder", func(t *testing.T) {
		result := checker.run(context.Background(), request)
		if result.Code != "ok" || len(result.Verdicts) != 2 || result.Verdicts[0].Reason != check.ReasonCalled || result.Verdicts[1].Reason != check.ReasonNotARepository {
			t.Fatalf("result = %+v", result)
		}
		if len(gitIn) != 1 || gitIn[0] != folder {
			t.Fatalf("git ran in %v, want the prompted pane's %s", gitIn, folder)
		}
	})

	t.Run("[TC-PDAGENT-219] a session that is not here, and a check with no rules, are answered with a code", func(t *testing.T) {
		missing := request
		other := "$9"
		missing.TmuxID = &other
		if result := checker.run(context.Background(), missing); result.Code != "SESSION_NOT_FOUND" || len(result.Verdicts) != 0 {
			t.Fatalf("missing session = %+v", result)
		}
		empty := request
		empty.Rules = nil
		if result := checker.run(context.Background(), empty); result.Code != "CHECK_INVALID" {
			t.Fatalf("no rules = %+v", result)
		}
	})
}

func stringPointer(value string) *string { return &value }

func TestSessionCheckFrame(t *testing.T) {
	t.Run("[TC-PDAGENT-220] a sessionCheck frame is answered on the same commandId", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "activity")
		observer := activity.NewObserver(activity.Options{Hooks: &activity.HookStore{Dir: dir}})
		h := start(t, func(options *Options) { options.Activity = observer })
		h.welcome(nil)
		session := "5b0c1d2e-3f4a-4b5c-8d6e-7f8091a2b3c4"
		tool := "Bash"
		command := protocol.SessionCheck{CommandID: "6f0b8c1e-2a1d-4c3b-9e8f-0a1b2c3d4e5f", Backend: "native", SessionID: &session, TimeoutMs: 5_000,
			Rules: []protocol.SessionCheckRule{{ID: "push", Kind: "didNot", Tool: &tool}}}
		h.session.send(&protocol.SessionCheckFrame{Check: command})
		var result *protocol.SessionCheckResultFrame
		waitUntil(t, "the check's result", func() bool {
			for _, frame := range h.session.sent() {
				if got, ok := frame.(*protocol.SessionCheckResultFrame); ok {
					result = got
					return true
				}
			}
			return false
		})
		// This agent runs no native sessions: the session is not here.
		if result.Result.CommandID != command.CommandID || result.Result.Code != "SESSION_NOT_FOUND" {
			t.Fatalf("result = %+v", result.Result)
		}
	})
}
