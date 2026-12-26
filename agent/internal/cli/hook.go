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
// is Claude's own JSON, after the state is recorded: that notes are waiting for this
// session (hookNotes), or, once, what the agent installed and how to undo it (hookTold).
func commandHook(ctx context.Context, argv []string, deps Deps) int {
	// When the event reached this hook, before anything here can be slow: the
	// record orders events by it (HookStore.ApplyAt).
	stamp := activity.Stamp()
	if len(argv) == 0 {
		return exitOK
	}
	adapter := argv[0]
	if len(argv) > 1 && argv[1] == hookWaitWord {
		return commandHookWait(ctx, adapter, len(argv) > 2, deps)
	}
	if len(argv) > 1 && argv[1] == hookInletWord {
		return commandHookInlet(ctx, adapter, argv[2:], deps)
	}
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
	session, _ := activity.SessionKey(getenv)
	dir := activity.DefaultHookDir()
	store := &activity.HookStore{Dir: dir}
	store.MarkSeen(adapter, now)
	pid, ok := hookCLIProcess(adapter)
	if ok && hookCLIDetached(pid) {
		// ⚠ A HOOK OF A PROCESS IN NO TERMINAL SPEAKS FOR NONE. Its key is the
		// terminal whoever started that process ran in, which may now run another
		// CLI: its record, its end and its tool calls are not that terminal's.
		// The hook ran all the same (MarkSeen), which is what says it is trusted.
		// That it ran from there is what lets the agent call the CLI's hooks unheard.
		store.MarkDetached(adapter, now)
		return exitOK
	}
	if ok && hookCLIInside(store, key, pid) {
		// ⚠ NOR DOES A CLI ANOTHER CLI RUNS (`claude -p` in a conversation's own command).
		// The terminal's record, its notes and its end are the conversation's that a person
		// sees there. What the inner one's tools did stays in the tool record: the outer
		// turn had it done.
		if called {
			_ = activity.ToolRecord{Dir: dir}.Append(key, tool, now)
		}
		return exitOK
	}
	if parsed && update.End {
		// The CLI ended, not the terminal: the tool record stays for a check that
		// asks about it afterwards, and goes when the terminal does.
		_ = store.RemoveOf(key, pid)
		if release, alone := store.HoldAsk(session); alone {
			if session != key {
				// Nobody waits for the session's notes: what it was told went with this CLI.
				store.ForgetTold(session, now.UnixMilli())
			}
			release()
		}
		return exitOK
	}
	if ok {
		if called {
			_ = activity.ToolRecord{Dir: dir}.Append(key, tool, now)
		}
		if parsed {
			_ = store.ApplyAt(key, adapter, update, pid, now.UnixMilli(), stamp)
			if len(argv) == 1 {
				hookConversation(ctx, deps.LocalAsk, local.SocketPath(deps.Env), adapter, update, payload)
			}
		}
	}
	if update.Woken || adapter == "opencode" && opencodeWoken(payload) {
		store.ToldByPrompt(session, now)
		if adapter != "claude" { // whose hook asks at every prompt (hookNotes)
			hookPrompted(ctx, session, store, deps.LocalAsk, local.SocketPath(deps.Env), now)
		}
	}
	// The session's notes are the agent's to find, from this process: no CLI pid needed.
	// ⚠ NOT ON A SUBAGENT'S EVENT. A note is told once, and what a subagent's tool call is
	// told is the subagent's alone: the conversation the note is for would never hear of it.
	if parsed && adapter == "claude" && !update.Sub {
		if line := hookNotes(ctx, update.Event, session, store, deps.LocalAsk, local.SocketPath(deps.Env), now, ownCommand(deps)); line != "" {
			fmt.Fprintln(deps.Stdout, line)
		} else if ok && len(argv) == 1 {
			// One answer per run: with notes to tell, this waits for the next session.
			if line := hookTold(ctx, payload, pid, deps, getenv); line != "" {
				fmt.Fprintln(deps.Stdout, line)
			}
		}
	}
	return exitOK
}

// hookCLIProcess is cliProcess; a test replaces it, since a test may itself run under a CLI.
var hookCLIProcess = cliProcess

// hookCLIDetached is activity.Detached; a test replaces it, since a test cannot
// make the process it runs in a daemon.
var hookCLIDetached = activity.Detached

// hookCLIInside says the CLI pid runs inside the one the terminal's record is of: that
// one is among the processes that started it. A wrapper named like the CLI is not
// taken for an outer one, as it has no record.
func hookCLIInside(store *activity.HookStore, key string, pid int) bool {
	record, ok := store.Read(key)
	if !ok || record.PID <= 1 || record.PID == pid || record.Boot != activity.BootID() {
		return false
	}
	table, ok := activity.Snapshot()
	if !ok {
		return false
	}
	proc, ok := table.Proc(pid)
	for range 64 {
		if !ok || proc.PPID <= 1 {
			return false
		}
		if proc.PPID == record.PID {
			outer, ok := table.Proc(record.PID)
			if !ok {
				return false
			}
			_, ok = activity.Match(activity.Builtin(), activity.ProcessNames(outer.Comm, table.Argv(outer.PID)))
			return ok
		}
		proc, ok = table.Proc(proc.PPID)
	}
	return false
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
