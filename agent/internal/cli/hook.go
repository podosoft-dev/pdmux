package cli

import (
	"io"
	"os"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// hookPayloadMax bounds what a hook reads. Claude Code sends a tool's whole
// input and response on some events; the state needs none of it.
const hookPayloadMax = 1 << 20

// commandHook records what an AI CLI's hook reports for the terminal it runs
// in: `pdmux-agent hook <claude|codex|opencode> [payload]`. The payload is on
// stdin, or the argument a Codex `notify` program receives.
//
// ⚠ IT PRINTS NOTHING AND ALWAYS EXITS 0. Claude Code adds a hook's output to
// the conversation on some events and reads exit code 2 as "block this"; a
// status reporter must never change what the CLI does.
func commandHook(argv []string, deps Deps) int {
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
	pid, ok := cliProcess(adapter)
	if !ok {
		return exitOK
	}
	if called {
		_ = activity.ToolRecord{Dir: dir}.Append(key, tool, now)
	}
	if parsed {
		_ = store.Apply(key, adapter, update, pid, now.UnixMilli())
	}
	return exitOK
}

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
