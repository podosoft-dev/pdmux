package cli

import (
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// A shared process runs the hooks of every session of its CLI with the
// environment of the session that started it (Codex 0.178.0's app-server
// daemon, measured: docs/AUTOMATION.md §2.2).
func TestHookFromSharedProcess(t *testing.T) {
	// The inherited key: the terminal the daemon's first session ran in, which
	// now runs Claude Code with hooks that work.
	env := map[string]string{"PDMUX_SESSION_ID": "11111111-1111-4111-8111-111111111111"}
	key := activity.NativeKey(env["PDMUX_SESSION_ID"])
	claude := activity.HookRecord{Adapter: "claude", State: activity.StateBusy, Event: "UserPromptSubmit", At: 1_000, PID: 4242}

	setup := func(t *testing.T, detached bool) (*activity.HookStore, string) {
		t.Helper()
		t.Setenv("HOME", t.TempDir())
		dir := activity.DefaultHookDir()
		store := &activity.HookStore{Dir: dir}
		if err := store.Write(key, claude); err != nil {
			t.Fatal(err)
		}
		found, wasDetached := hookCLIProcess, hookCLIDetached
		t.Cleanup(func() { hookCLIProcess, hookCLIDetached = found, wasDetached })
		hookCLIProcess = func(string) (int, bool) { return 777, true }
		hookCLIDetached = func(pid int) bool { return detached && pid == 777 }
		return store, dir
	}
	hook := func(t *testing.T, payload string) {
		t.Helper()
		var stdout bytes.Buffer
		if code := Main(context.Background(), []string{"hook", "codex", payload}, Deps{Stdout: &stdout, Stderr: &stdout, Env: env}); code != 0 {
			t.Fatalf("exit %d %s", code, stdout.String())
		}
	}

	t.Run("[TC-PDAGENT-499] a hook of a process in no terminal leaves the inherited terminal's record, end and tool calls alone", func(t *testing.T) {
		store, dir := setup(t, true)
		hook(t, `{"hook_event_name":"UserPromptSubmit","session_id":"s2","prompt":"hi"}`)
		hook(t, `{"hook_event_name":"PreToolUse","session_id":"s2","tool_name":"Bash","tool_use_id":"c1","tool_input":{"command":"ls"}}`)
		hook(t, `{"hook_event_name":"Stop","session_id":"s2"}`)
		if got, ok := store.Read(key); !ok || got.Adapter != "claude" || got.PID != claude.PID || got.State != claude.State {
			t.Fatalf("the terminal's record became %+v (%v)", got, ok)
		}
		if lines, _ := (activity.ToolRecord{Dir: dir}).Read(key, time.Now()); len(lines) != 0 {
			t.Fatalf("tool calls went to the terminal: %+v", lines)
		}
		hook(t, `{"hook_event_name":"SessionEnd","session_id":"s2"}`)
		if _, ok := store.Read(key); !ok {
			t.Fatal("the daemon's session end removed the terminal's record")
		}
		// The hook ran, which is what tells a trusted hook from one that is not.
		if store.SeenAt("codex") == 0 {
			t.Fatal("the hook was not seen")
		}
	})

	t.Run("[TC-PDAGENT-499] a hook of a CLI in the terminal still writes the terminal's record", func(t *testing.T) {
		store, _ := setup(t, false)
		hook(t, `{"hook_event_name":"UserPromptSubmit","session_id":"s1","prompt":"hi"}`)
		if got, ok := store.Read(key); !ok || got.Adapter != "codex" || got.PID != 777 {
			t.Fatalf("record %+v (%v)", got, ok)
		}
	})

	t.Run("[TC-PDAGENT-513] only a hook of a process in no terminal marks that the CLI's hooks run there", func(t *testing.T) {
		store, _ := setup(t, false)
		hook(t, `{"hook_event_name":"Stop","session_id":"s1"}`)
		if store.SeenAt("codex") == 0 || store.DetachedAt("codex") != 0 {
			t.Fatalf("a terminal's hook: seen %d, detached %d", store.SeenAt("codex"), store.DetachedAt("codex"))
		}
		store, _ = setup(t, true)
		hook(t, `{"hook_event_name":"Stop","session_id":"s2"}`)
		if store.DetachedAt("codex") == 0 {
			t.Fatal("the shared process's hook was not marked")
		}
	})
}
