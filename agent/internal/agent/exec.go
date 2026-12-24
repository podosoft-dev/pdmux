package agent

// Running one command on this host and reporting how it went.
//
// WHY THIS IS NOT A TERMINAL: a PTY session hands back the shell's prompt, its
// echo and ANSI escapes, and no exit status. A caller that has to decide whether
// a command succeeded cannot do it from that stream — which is exactly the
// judgement an automated caller makes. This pass trades interactivity for an
// answer.
//
// ⚠ NO SHELL IS INVOLVED. The contract carries the binary and its arguments
// separately and `sys.Run` execs the binary directly, so a semicolon in an
// argument is a semicolon in an argument. Assembling a command line here — even
// once, even "just for cwd" — would hand every caller a shell injection.

import (
	"context"
	"path/filepath"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// execSlots bounds how many commands may run at once.
//
// The other passes guard themselves with a single "already running" flag, but
// that shape is wrong here: two unrelated commands are a legitimate thing to ask
// for, while an unbounded number is how a caller turns the agent into a fork
// bomb on somebody's workstation. A refusal is an answer, so a caller that hits
// the ceiling is told rather than left waiting.
const execSlots = 4

// execOutputMax mirrors the contract's cap.
//
// ⚠ NOT `sys.DefaultMaxOutput` (32 MiB). That is the right number for output the
// agent consumes locally and the wrong one for output it puts on a websocket for
// a caller to read. Truncating here means the frame always validates; saying so
// in `truncated` means nobody reads a cut-off log as a finished one.
const execOutputMax = protocol.ExecOutputMax

// handleExec runs one command and sends its result, whatever happens.
//
// EVERY PATH ANSWERS. A caller is blocked on `commandId` until something comes
// back, so a refusal, a missing binary and a timeout are all results — silence
// is the one outcome that would leave it waiting forever.
func (a *Agent) handleExec(ctx context.Context, command protocol.AgentExec) {
	select {
	case a.execSlots <- struct{}{}:
		defer func() { <-a.execSlots }()
	default:
		a.sendExecRefusal(command, "EXEC_BUSY", "The agent is already running the maximum number of commands")
		return
	}

	if !a.client.Connected() {
		// Nowhere to send the answer, so running it would be pure side effect.
		return
	}

	cwd := ""
	if command.Cwd != nil {
		cwd = *command.Cwd
	}
	started := time.Now()
	/**
	 * ⚠ RESOLVED, NOT JUST LOOKED UP ON PATH. A service manager's PATH is not a
	 * person's: launchd hands the agent neither homebrew prefix, and systemd omits
	 * whatever a user installed under their home. The session collector already
	 * resolves the same way and for the same reason (`collect/sessions.go`), and the
	 * copy-mode control added on top of `exec` reaches `tmux` through this line — a
	 * macOS host would otherwise answer COMMAND_NOT_FOUND for a binary it has.
	 *
	 * Additive: an absolute path is returned untouched, a PATH hit wins first, and a
	 * genuinely missing binary comes back unchanged and still fails as COMMAND_NOT_FOUND.
	 */
	loginPath := a.commandPath(ctx, command.Command)
	lease := a.credentials.Lease(ctx)
	defer lease.Release()
	binary := sys.ResolveBinaryIn(command.Command, loginPath, "")
	options := sys.Options{
		TimeoutMs: command.TimeoutMs,
		Dir:       cwd,
		MaxOutput: execOutputMax,
		KeepTail:  true,
		// ⚠ NOT THE AGENT'S OWN ENVIRONMENT: what configures the agent, the host's credential
		// among it, is no command's to read, as it is no terminal's and no git hook's.
		Env: commandEnv(sys.ChildEnv(), loginPath, givenTo(binary, lease), command.Context),
		// Also a command that was given none can print one, from a file for instance.
		Hide: lease.Values(),
	}
	if command.Stdin != nil {
		// Written to the process's standard input, which is then closed. ⚠ NEVER
		// LOGGED: it can carry a prompt. os/exec copies it from a goroutine and
		// stops when the process exits or is killed at the timeout, so a command
		// that never reads its input still finishes. Absent, the process gets the
		// null device, as before.
		options.Stdin = strings.NewReader(*command.Stdin)
	}
	var live *liveOutput
	if command.Stream != nil && *command.Stream {
		live = a.startLiveOutput(command.CommandID)
		options.WatchStdout, options.WatchStderr = liveWriter{live, &live.stdout}, liveWriter{live, &live.stderr}
	}
	outcome := sys.Run(ctx, binary, command.Args, options)
	if live != nil {
		live.finish()
	}

	result := protocol.NewExecResult()
	result.CommandID = command.CommandID
	result.ExitCode = outcome.Code
	fillOutput(&result, outcome)
	result.TimedOut = outcome.TimedOut
	if outcome.NotFound {
		// A fact about the host, not a failure of ours: the caller should install it
		// or call something else, and neither is helped by a bare exit code.
		code := "COMMAND_NOT_FOUND"
		result.Code = &code
		result.Message = "The command is not installed on this host"
	}

	a.logger.Info("Ran a command",
		log.F("command", command.Command),
		log.F("exitCode", result.ExitCode),
		log.F("timedOut", result.TimedOut),
		log.F("ms", time.Since(started).Milliseconds()))
	a.sendExecResult(result)
}

// sendExecRefusal answers without running anything.
func (a *Agent) sendExecRefusal(command protocol.AgentExec, code string, message string) {
	result := protocol.NewExecResult()
	result.CommandID = command.CommandID
	// -1 is `sys.Run`'s own value for "never started", which is the truth here.
	result.ExitCode = -1
	result.Code = &code
	result.Message = message
	a.sendExecResult(result)
}

// fillOutput puts both streams in the result and says whether either is cut.
//
// ⚠ FROM THE CUT COUNTS, NOT FROM THE LENGTH. `sys.Run` already holds a stream to the cap,
// so a length check here never saw one longer than it, and called a cut log whole.
func fillOutput(result *protocol.ExecResult, outcome sys.Result) {
	stdout, stdoutClipped := clipOutput(outcome.Stdout)
	stderr, stderrClipped := clipOutput(outcome.Stderr)
	result.Stdout, result.Stderr = stdout, stderr
	result.Truncated = outcome.StdoutCut > 0 || outcome.StderrCut > 0 || stdoutClipped || stderrClipped
}

// clipOutput holds one stream to the contract's cap and says whether it had to. `sys.Run`
// keeps the start and the end within the cap already (KeepTail); this is the frame's
// guarantee should that ever change.
func clipOutput(text string) (string, bool) {
	if len(text) <= execOutputMax {
		return text, false
	}
	return text[:execOutputMax], true
}

// loginPathWait bounds how long a command waits for the login PATH to be read at
// start; past it the command runs as it always did.
const loginPathWait = 15 * time.Second

// readLoginPath reads the account's login PATH once, when the agent starts. Never
// fatal: a shell that fails, hangs or answers nothing leaves execPath empty and
// commands run with the service's own PATH.
func (a *Agent) readLoginPath(ctx context.Context) {
	defer close(a.execPathReady)
	if a.loginPathFn == nil {
		return
	}
	a.execPath = strings.TrimSpace(a.loginPathFn(ctx))
	if a.execPath == "" {
		a.logger.Info("The login shell gave no PATH; commands keep the service's")
		return
	}
	a.logger.Info("Read the login shell's PATH for commands",
		log.F("entries", len(filepath.SplitList(a.execPath))))
}

// waitLoginPath is the login PATH, "" when there is none or it is not ready in time.
func (a *Agent) waitLoginPath(ctx context.Context) string {
	select {
	case <-a.execPathReady:
		return a.execPath
	case <-ctx.Done():
	case <-time.After(loginPathWait):
	}
	return ""
}
