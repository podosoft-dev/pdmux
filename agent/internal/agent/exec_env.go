package agent

import (
	"strconv"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// The variables a command that a workflow runs finds its run by.
const (
	envRunID      = "PDMUX_RUN_ID"
	envWorkflowID = "PDMUX_WORKFLOW_ID"
	envNodeID     = "PDMUX_NODE_ID"
	// Which attempt of the step it is, and why it was sent (protocol.ExecContext).
	envAttempt      = "PDMUX_ATTEMPT"
	envAttemptCause = "PDMUX_ATTEMPT_CAUSE"
)

// commandEnv is the environment of one command: inherited, with PATH replaced by
// the login shell's when there is one, and the run the command is for.
//
// ⚠ THE FIVE NAMES ARE REMOVED FIRST, WHETHER OR NOT THERE IS A RUN. An agent
// started from inside a workflow's command inherits that run's values, and every
// command it ran afterwards would say it belongs to a run that ended long ago.
//
// ⚠ ONLY THESE FIVE. The frame carries values for fixed names and no names of
// its own, so it cannot set the loader's or the shell's variables.
func commandEnv(inherited []string, loginPath string, run *protocol.ExecContext) []string {
	env := sys.EnvWithout(inherited, envRunID, envWorkflowID, envNodeID, envAttempt, envAttemptCause)
	if loginPath != "" {
		// ⚠ ONLY PATH IS REPLACED. A CLI whose shebang is `#!/usr/bin/env node` finds its
		// interpreter through the child's PATH, and the service's is the distro's. No shell
		// is involved: this is an environment entry.
		env = sys.EnvWithPath(env, loginPath)
	}
	if run == nil {
		return env
	}
	env = append(env, envRunID+"="+run.RunID, envWorkflowID+"="+run.WorkflowID, envNodeID+"="+run.NodeID)
	// A server that says neither leaves both unset: a command must not read "1" or
	// "first" that nobody said.
	if run.Attempt != nil {
		env = append(env, envAttempt+"="+strconv.Itoa(*run.Attempt))
	}
	if run.Cause != nil {
		env = append(env, envAttemptCause+"="+*run.Cause)
	}
	return env
}
