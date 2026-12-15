package cli

import (
	"context"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
)

// hookPayloadMax bounds what a hook reads. Claude Code sends a tool's whole
// input and response on some events; the state needs none of it.
const hookPayloadMax = 1 << 20

// commandHook records what an AI CLI's hook reports for the terminal it runs
// in: `pdmux-agent hook <claude|codex|opencode> [payload]`. The payload is on
// stdin, or the argument a Codex `notify` program receives.
//
// ⚠ IT ALWAYS EXITS 0, AND PRINTS ONE THING ONLY. Claude Code adds a hook's
// output to the conversation on some events and reads exit code 2 as "block
// this"; a status reporter must never change what the CLI does. The one thing
// is Claude Code's line that notes are waiting for this session (hookNotes): a
// count and a command, as Claude's own JSON, after the state is recorded.
func commandHook(ctx context.Context, argv []string, deps Deps) int {
	// When the event reached this hook, before anything here can be slow: the
	// record orders events by it (HookStore.ApplyAt).
	stamp := activity.Stamp()
	if len(argv) == 0 {
		return exitOK
	}
	adapter := argv[0]
	var payload []byte
	if len(argv) > 1 {
		payload = []byte(argv[1])
	} else {
		stdin := deps.Stdin
		if stdin == nil {
			stdin = os.Stdin
		}
		payload, _ = io.ReadAll(io.LimitReader(stdin, hookPayloadMax))
	}
	now := time.Now()
	update, parsed := activity.ParseHook(adapter, payload)
	tool, called := activity.ParseToolHook(adapter, payload, now)
	if !parsed && !called {
		return exitOK
	}
	getenv := os.Getenv
	if deps.Env != nil {
		getenv = func(name string) string { return deps.Env[name] }
	}
	key, ok := activity.KeyFromEnv(getenv)
	if !ok {
		return exitOK
	}
	dir := activity.DefaultHookDir()
	store := &activity.HookStore{Dir: dir}
	if parsed && update.End {
		// The CLI ended, not the terminal: the tool record stays for a check that
		// asks about it afterwards, and goes when the terminal does.
		_ = store.Remove(key)
		return exitOK
	}
	if pid, ok := hookCLIProcess(adapter); ok {
		if called {
			_ = activity.ToolRecord{Dir: dir}.Append(key, tool, now)
		}
		if parsed {
			_ = store.ApplyAt(key, adapter, update, pid, now.UnixMilli(), stamp)
		}
	}
	// The session's notes are the agent's to find, from this process: no CLI pid needed.
	if parsed && adapter == "claude" {
		if line := hookNotes(ctx, update.Event, key, store, deps.LocalAsk, local.SocketPath(deps.Env), now); line != "" {
			fmt.Fprintln(deps.Stdout, line)
		}
	}
	return exitOK
}

// hookCLIProcess is cliProcess; a test replaces it, since a test may itself run under a CLI.
var hookCLIProcess = cliProcess

// cliProcess is the AI CLI that ran this hook: the nearest ancestor its profile
// knows. A hook runs under a shell the CLI started, or directly under it.
func cliProcess(adapter string) (int, bool) {
	table, ok := activity.Snapshot()
	if !ok {
		return 0, false
	}
	var profile []activity.Profile
	for _, p := range activity.Builtin() {
		if p.ID == adapter {
			profile = append(profile, p)
		}
	}
	pid := os.Getppid()
	for range 16 {
		proc, ok := table.Proc(pid)
		if !ok || pid <= 1 {
			return 0, false
		}
		if _, ok := activity.Match(profile, activity.ProcessNames(proc.Comm, table.Argv(pid))); ok {
			return pid, true
		}
		pid = proc.PPID
	}
	return 0, false
}
