package agent

import (
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/coder/websocket"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// envRunner starts an agent and returns what a command it runs sees in its
// environment: the program prints it, so a variable given twice would show twice.
func envRunner(t *testing.T, mutate func(*Options)) func(run *protocol.ExecContext) map[string][]string {
	t.Helper()
	h := start(t, mutate)
	h.welcome(nil)
	waitUntil(t, "the welcome to be adopted", func() bool { return h.agent.HostID() == testHostID })
	return runsEnv(t, h)
}

func runsEnv(t *testing.T, h *harness) func(run *protocol.ExecContext) map[string][]string {
	count := 0
	return func(run *protocol.ExecContext) map[string][]string {
		t.Helper()
		count++
		command := protocol.NewAgentExec()
		command.CommandID = fmt.Sprintf("00000000-0000-4000-8000-%012d", count)
		// Encoded, because the agent hides the values of credentials in what a command prints.
		command.Command, command.Args = "sh", []string{"-c", "env | base64"}
		command.TimeoutMs = 10_000
		command.Context = run
		h.session.send(&protocol.ExecFrame{Exec: command})
		waitUntil(t, "the result to come back", func() bool { return len(framesOf[*protocol.ExecResultFrame](h)) == count })
		got := framesOf[*protocol.ExecResultFrame](h)[count-1].Result
		if got.ExitCode != 0 || got.Code != nil {
			t.Fatalf("env did not run: %+v", got)
		}
		text, err := base64.StdEncoding.DecodeString(got.Stdout)
		if err != nil {
			t.Fatal(err)
		}
		seen := map[string][]string{}
		for _, line := range strings.Split(string(text), "\n") {
			if name, value, ok := strings.Cut(line, "="); ok {
				seen[name] = append(seen[name], value)
			}
		}
		return seen
	}
}

func wantOne(t *testing.T, seen map[string][]string, name, value string) {
	t.Helper()
	if got := seen[name]; len(got) != 1 || got[0] != value {
		t.Errorf("%s = %q, want %q once", name, got, value)
	}
}

func wantNone(t *testing.T, seen map[string][]string, names ...string) {
	t.Helper()
	for _, name := range names {
		if got := seen[name]; got != nil {
			t.Errorf("%s = %q, want it absent", name, got)
		}
	}
}

func TestExecContext(t *testing.T) {
	first := &protocol.ExecContext{RunID: "00000000-0000-4000-8000-0000000000a1", WorkflowID: "00000000-0000-4000-8000-0000000000b1", NodeID: "lock"}
	second := &protocol.ExecContext{RunID: "00000000-0000-4000-8000-0000000000a2", WorkflowID: first.WorkflowID, NodeID: "reset"}

	t.Run("[TC-PDFLOW-992] a command is given its run, its workflow and its step", func(t *testing.T) {
		login := t.TempDir() + string(os.PathListSeparator) + os.Getenv("PATH")
		for name, mutate := range map[string]func(*Options){
			"the service's PATH": nil,
			"a login PATH":       func(o *Options) { o.LoginPath = func(context.Context) string { return login } },
		} {
			t.Run(name, func(t *testing.T) {
				run := envRunner(t, mutate)
				for _, want := range []*protocol.ExecContext{first, second} {
					seen := run(want)
					wantOne(t, seen, "PDMUX_RUN_ID", want.RunID)
					wantOne(t, seen, "PDMUX_WORKFLOW_ID", want.WorkflowID)
					wantOne(t, seen, "PDMUX_NODE_ID", want.NodeID)
				}
			})
		}
	})

	t.Run("[TC-PDAGENT-392] [TC-PDMCP-178] a command of no run has none of them, whatever the agent inherited", func(t *testing.T) {
		// As an agent started from inside a workflow's command has them.
		t.Setenv("PDMUX_RUN_ID", "stale-run")
		t.Setenv("PDMUX_WORKFLOW_ID", "stale-workflow")
		t.Setenv("PDMUX_NODE_ID", "stale-node")
		t.Setenv("TEAM_RUN_ID", "kept")
		run := envRunner(t, nil)

		seen := run(nil)
		wantNone(t, seen, "PDMUX_RUN_ID", "PDMUX_WORKFLOW_ID", "PDMUX_NODE_ID")
		wantOne(t, seen, "TEAM_RUN_ID", "kept")
		wantOne(t, seen, "PATH", os.Getenv("PATH"))

		// The run's own values take the place of the inherited ones, and do not outlive their command.
		wantOne(t, run(first), "PDMUX_RUN_ID", first.RunID)
		wantNone(t, run(nil), "PDMUX_RUN_ID", "PDMUX_WORKFLOW_ID", "PDMUX_NODE_ID")
	})

	t.Run("[TC-PDAGENT-393] a frame with a field this agent does not know still runs its command", func(t *testing.T) {
		// What an agent older than the run's context does with it: the decoder is the same.
		h := start(t, nil)
		h.welcome(nil)
		waitUntil(t, "the welcome to be adopted", func() bool { return h.agent.HostID() == testHostID })
		raw := `{"type":"exec","exec":{"commandId":"00000000-0000-4000-8000-000000000001","command":"echo","args":["ran"],"cwd":null,"timeoutMs":5000,"later":{"runId":"x"}}}`
		if err := h.session.conn.Write(context.Background(), websocket.MessageText, []byte(raw)); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "the result to come back", func() bool { return len(framesOf[*protocol.ExecResultFrame](h)) == 1 })
		if got := framesOf[*protocol.ExecResultFrame](h)[0].Result; got.Stdout != "ran\n" || got.ExitCode != 0 || got.Code != nil {
			t.Fatalf("the command did not run as before: %+v", got)
		}
	})

	t.Run("[TC-PDAUTO-502] a command is given which attempt it is and why, and neither outlives it or is inherited", func(t *testing.T) {
		t.Setenv("PDMUX_ATTEMPT", "9")
		t.Setenv("PDMUX_ATTEMPT_CAUSE", "stale")
		run := envRunner(t, nil)
		for attempt, cause := range map[int]string{1: "first", 2: "retry", 3: "lost", 4: "not-sent", 5: "manual", 6: "pending", 7: "a-word-of-a-later-server"} {
			seen := run(&protocol.ExecContext{RunID: first.RunID, WorkflowID: first.WorkflowID, NodeID: first.NodeID, Attempt: &attempt, Cause: &cause})
			wantOne(t, seen, "PDMUX_ATTEMPT", strconv.Itoa(attempt))
			wantOne(t, seen, "PDMUX_ATTEMPT_CAUSE", cause)
			wantOne(t, seen, "PDMUX_NODE_ID", first.NodeID)
		}
		// A server that does not say, and a command of no run.
		wantNone(t, run(first), "PDMUX_ATTEMPT", "PDMUX_ATTEMPT_CAUSE")
		wantNone(t, run(nil), "PDMUX_ATTEMPT", "PDMUX_ATTEMPT_CAUSE")
	})

	t.Run("[TC-PDAUTO-503] a context with fields this agent does not know still runs its command, in exec and in a job", func(t *testing.T) {
		// What an agent older than the attempt does with it: the decoder is the same.
		context := `"context":{"runId":"` + first.RunID + `","workflowId":"` + first.WorkflowID + `","nodeId":"lock","attempt":2,"cause":"a-later-word","later":{"x":1}}`
		exec, err := protocol.DecodeDownstream([]byte(`{"type":"exec","exec":{"commandId":"00000000-0000-4000-8000-000000000001","command":"true","args":[],"cwd":null,"timeoutMs":1000,` + context + `}}`))
		if err != nil {
			t.Fatal(err)
		}
		job, err := protocol.DecodeDownstream([]byte(`{"type":"jobStart","job":{"jobId":"00000000-0000-4000-8000-000000000002","command":"true","args":[],"cwd":null,"timeoutMs":1000,` + context + `}}`))
		if err != nil {
			t.Fatal(err)
		}
		for name, got := range map[string]*protocol.ExecContext{"exec": exec.(*protocol.ExecFrame).Exec.Context, "jobStart": job.(*protocol.JobStartFrame).Job.Context} {
			if got == nil || got.NodeID != "lock" || got.Attempt == nil || *got.Attempt != 2 || got.Cause == nil || *got.Cause != "a-later-word" {
				t.Errorf("%s: context = %+v", name, got)
			}
		}
	})

	t.Run("[TC-PDPROTO-061] a name the sender adds to the frame is not a variable", func(t *testing.T) {
		frame, err := protocol.DecodeDownstream([]byte(`{"type":"exec","exec":{"commandId":"00000000-0000-4000-8000-000000000001","command":"env","args":[],"cwd":null,"timeoutMs":1000,` +
			`"context":{"runId":"` + first.RunID + `","workflowId":"` + first.WorkflowID + `","nodeId":"lock","LD_PRELOAD":"/x"},"env":{"LD_PRELOAD":"/x"}}}`))
		if err != nil {
			t.Fatal(err)
		}
		command := frame.(*protocol.ExecFrame).Exec
		if command.Context == nil || *command.Context != *first {
			t.Fatalf("context = %+v", command.Context)
		}
		env := commandEnv([]string{"HOME=/home/x"}, "", nil, command.Context)
		want := []string{"HOME=/home/x", "PDMUX_RUN_ID=" + first.RunID, "PDMUX_WORKFLOW_ID=" + first.WorkflowID, "PDMUX_NODE_ID=lock"}
		if strings.Join(env, "\n") != strings.Join(want, "\n") {
			t.Fatalf("env = %q, want %q", env, want)
		}
	})
}
