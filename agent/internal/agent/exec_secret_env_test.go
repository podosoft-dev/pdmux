package agent

import (
	"context"
	"os"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// What configures the agent is the agent's own: a command it runs for somebody
// else does not read it.
func TestExecDoesNotInheritTheAgentsOwnSettings(t *testing.T) {
	// A workflow's command (host.exec, and the CLI of an agent.judge) names its
	// run; one asked for through MCP does not. The agent runs both the same way.
	forRun := &protocol.ExecContext{RunID: "00000000-0000-4000-8000-0000000000a1", WorkflowID: "00000000-0000-4000-8000-0000000000b1", NodeID: "judge"}
	callers := map[string]*protocol.ExecContext{"a workflow": forRun, "MCP": nil}

	t.Run("[TC-PDAGENT-402] [TC-PDAGENT-406] the host's credential is not in a command's environment", func(t *testing.T) {
		t.Setenv("PDMUX_TOKEN", "not-for-commands")
		run := envRunner(t, nil)
		for name, caller := range callers {
			seen := run(caller)
			if got := seen["PDMUX_TOKEN"]; got != nil {
				t.Errorf("%s: the command has PDMUX_TOKEN", name)
			}
			for variable, values := range seen {
				for _, value := range values {
					if value == "not-for-commands" {
						t.Errorf("%s: the credential is in %s", name, variable)
					}
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-403] [TC-PDAGENT-406] nor is anything else that configures the agent", func(t *testing.T) {
		for _, name := range sys.AgentEnv {
			// PDMUX_LOG_LEVEL and the like are read when the agent starts, which has no use for this value.
			t.Setenv(name, "agents-own")
		}
		run := envRunner(t, nil)
		for _, caller := range callers {
			wantNone(t, run(caller), sys.AgentEnv...)
			wantNone(t, run(caller), "PDMUX_CONFIG", "PDMUX_STATE_DIR")
		}
	})

	t.Run("[TC-PDAGENT-404] a person's own variables and the locale stay", func(t *testing.T) {
		t.Setenv("PDMUX_TOKEN", "not-for-commands")
		t.Setenv("PDMUX_TEAM", "build")
		t.Setenv("PDMUX_TOKEN_FILE", "/srv/token")
		t.Setenv("LANG", "ko_KR.UTF-8")
		t.Setenv("LC_ALL", "ko_KR.UTF-8")
		seen := envRunner(t, nil)(nil)
		wantOne(t, seen, "PDMUX_TEAM", "build")
		wantOne(t, seen, "PDMUX_TOKEN_FILE", "/srv/token")
		wantOne(t, seen, "LANG", "ko_KR.UTF-8")
		wantOne(t, seen, "LC_ALL", "ko_KR.UTF-8")
		wantOne(t, seen, "HOME", os.Getenv("HOME"))
	})

	t.Run("[TC-PDAGENT-405] the PATH is the login shell's, as before", func(t *testing.T) {
		t.Setenv("PDMUX_TOKEN", "not-for-commands")
		login := t.TempDir() + string(os.PathListSeparator) + os.Getenv("PATH")
		seen := envRunner(t, func(o *Options) { o.LoginPath = func(context.Context) string { return login } })(nil)
		wantOne(t, seen, "PATH", login)
		wantNone(t, seen, "PDMUX_TOKEN")
		wantOne(t, envRunner(t, nil)(nil), "PATH", os.Getenv("PATH"))
	})

	t.Run("[TC-PDAGENT-407] the run the server names is not taken for one of them", func(t *testing.T) {
		t.Setenv("PDMUX_TOKEN", "not-for-commands")
		t.Setenv("PDMUX_RUN_ID", "stale-run")
		seen := envRunner(t, nil)(forRun)
		wantOne(t, seen, "PDMUX_RUN_ID", forRun.RunID)
		wantOne(t, seen, "PDMUX_WORKFLOW_ID", forRun.WorkflowID)
		wantOne(t, seen, "PDMUX_NODE_ID", forRun.NodeID)
		wantNone(t, seen, "PDMUX_TOKEN")
	})
}
