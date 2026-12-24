package agent

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/credential"
	"github.com/podosoft-dev/pdmux/agent/internal/fs"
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
// its own, so it cannot set the loader's or the shell's variables. given is the
// host's credentials, whose names have been looked at (credential.NameAllowed).
func commandEnv(inherited []string, loginPath string, given []string, run *protocol.ExecContext) []string {
	env := sys.EnvWithout(inherited, envRunID, envWorkflowID, envNodeID, envAttempt, envAttemptCause)
	for _, entry := range given {
		name, _, _ := strings.Cut(entry, "=")
		env = append(sys.EnvWithout(env, name), entry)
	}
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

// commandPath is the PATH a command is looked for in and runs with: the login shell's, "" when
// it is not known. The CLIs that pdmux installed come before it, so that a workflow runs the
// version that was set also where a person has another; without any it is as it always was.
//
// ⚠ NOT FOR TMUX, whose server would keep it for every session a person opens (givenTo).
func (a *Agent) commandPath(ctx context.Context, command string) string {
	login := a.waitLoginPath(ctx)
	bin := a.aiClis.Bin()
	if bin == "" || filepath.Base(command) == "tmux" {
		return login
	}
	if login == "" {
		login = os.Getenv("PATH")
	}
	return bin + string(filepath.ListSeparator) + login
}

// PinnedCLI is the full path that starts command in the version set in pdmux, "" where none
// is installed by it.
func (a *Agent) PinnedCLI(command string) string { return a.aiClis.Launcher(command) }

// ownFolders are where no credential goes: the agent's own files, and the CLIs it installs.
func ownFolders(aiCliDir string) []string {
	own := fs.OwnPaths()
	if aiCliDir != "" {
		own = append(own, aiCliDir)
	}
	return own
}

// givenTo is what of the host's credentials a command gets: all, or nothing for tmux.
//
// ⚠ A TMUX SERVER THAT THIS COMMAND WOULD START KEEPS ITS ENVIRONMENT for every session
// there will be, also after the credential was taken away. The server asks for tmux through
// the same frame as for any command. A script that calls tmux is not known here.
func givenTo(command string, lease *credential.Lease) []string {
	if name := filepath.Base(command); name == "tmux" {
		return nil
	}
	return lease.Env()
}
