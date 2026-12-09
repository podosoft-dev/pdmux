package activity

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestHookPayloads(t *testing.T) {
	t.Run("[TC-PDAUTO-009] Claude Code and Codex events map to states", func(t *testing.T) {
		cases := []struct {
			adapter, payload, state string
			end, ok                 bool
		}{
			{"claude", `{"hook_event_name":"SessionStart","model":"claude-opus-5-5","session_id":"x"}`, StateIdle, false, true},
			{"claude", `{"hook_event_name":"UserPromptSubmit","prompt":"hi"}`, StateBusy, false, true},
			{"claude", `{"hook_event_name":"PreToolUse","tool_name":"Bash"}`, StateBusy, false, true},
			{"claude", `{"hook_event_name":"PermissionRequest"}`, StateWaiting, false, true},
			{"claude", `{"hook_event_name":"Notification","notification_type":"permission_prompt"}`, StateWaiting, false, true},
			{"claude", `{"hook_event_name":"Notification","notification_type":"idle_prompt"}`, StateIdle, false, true},
			{"claude", `{"hook_event_name":"Notification","notification_type":"auth_success"}`, "", false, false},
			{"claude", `{"hook_event_name":"Stop"}`, StateIdle, false, true},
			{"claude", `{"hook_event_name":"SubagentStop"}`, "", false, false},
			{"claude", `{"hook_event_name":"SessionEnd"}`, "", true, true},
			{"codex", `{"hook_event_name":"PermissionRequest","model":"gpt"}`, StateWaiting, false, true},
			{"codex", `{"type":"agent-turn-complete","turn-id":"1"}`, StateIdle, false, true},
			{"opencode", `{"event":"session.status","state":"busy"}`, StateBusy, false, true},
			{"opencode", `{"event":"permission.asked","state":"waiting"}`, StateWaiting, false, true},
			{"opencode", `{"event":"session.status","state":"exploded"}`, "", false, false},
			{"opencode", `{"event":"session.deleted"}`, "", true, true},
			{"claude", `not json`, "", false, false},
			{"gemini", `{"hook_event_name":"Stop"}`, "", false, false},
		}
		for _, c := range cases {
			got, ok := ParseHook(c.adapter, []byte(c.payload))
			if ok != c.ok || got.State != c.state || got.End != c.end {
				t.Errorf("%s %s: got %+v ok=%v", c.adapter, c.payload, got, ok)
			}
		}
	})

	t.Run("[TC-PDAUTO-009] a model and effort are read in either shape and bounded", func(t *testing.T) {
		got, _ := ParseHook("claude", []byte(`{"hook_event_name":"SessionStart","model":{"id":"claude-opus-5-5","display_name":"Opus 5.5"},"effort":{"level":"xhigh"}}`))
		if got.Model != "Opus 5.5" || got.Effort != "xhigh" {
			t.Fatalf("got %+v", got)
		}
		long := make([]byte, 300)
		for i := range long {
			long[i] = 'm'
		}
		got, _ = ParseHook("claude", []byte(`{"hook_event_name":"Stop","model":"`+string(long)+"\\u0007\"}"))
		if len([]rune(got.Model)) != 128 {
			t.Fatalf("model kept %d characters", len(got.Model))
		}
	})

	t.Run("[TC-PDAUTO-009] the terminal is the tmux pane first, then the native session", func(t *testing.T) {
		env := map[string]string{"TMUX": "/tmp/tmux-1000/default,123,0", "TMUX_PANE": "%7", "PDMUX_SESSION_ID": "0b0d7f3e-1c2a-4b5e-8f00-0a1b2c3d4e5f"}
		key, ok := KeyFromEnv(func(name string) string { return env[name] })
		if !ok || key != TmuxKey("/tmp/tmux-1000/default", "%7") || key == TmuxKey("/tmp/other/default", "%7") {
			t.Fatalf("key %q", key)
		}
		delete(env, "TMUX")
		key, ok = KeyFromEnv(func(name string) string { return env[name] })
		if !ok || key != "n-0b0d7f3e-1c2a-4b5e-8f00-0a1b2c3d4e5f" {
			t.Fatalf("key %q", key)
		}
		env["PDMUX_SESSION_ID"] = "../../etc"
		if _, ok := KeyFromEnv(func(name string) string { return env[name] }); ok {
			t.Fatal("a path escaped into a key")
		}
	})

	t.Run("[TC-PDAUTO-009] records are written atomically into a private directory, and an open one is refused", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("no activity records on Windows")
		}
		dir := filepath.Join(t.TempDir(), "activity")
		store := &HookStore{Dir: dir}
		if err := store.Write("n-abc", HookRecord{Adapter: "claude", State: StateWaiting, PID: 9}); err != nil {
			t.Fatal(err)
		}
		if got, ok := store.Read("n-abc"); !ok || got.State != StateWaiting || got.PID != 9 {
			t.Fatalf("read %+v %v", got, ok)
		}
		if err := os.Chmod(dir, 0o777); err != nil {
			t.Fatal(err)
		}
		if _, ok := store.Read("n-abc"); ok {
			t.Fatal("read a record from a directory anyone can write")
		}
		if err := store.Write("n-abc", HookRecord{State: StateIdle}); err == nil {
			t.Fatal("wrote into a directory anyone can write")
		}
		_ = os.Chmod(dir, 0o700)
		if err := store.Remove("n-abc"); err != nil {
			t.Fatal(err)
		}
		if _, ok := store.Read("n-abc"); ok {
			t.Fatal("a removed record is still read")
		}
		if err := store.Write("../x", HookRecord{State: StateIdle}); err == nil {
			t.Fatal("a key escaped the directory")
		}
	})
}

func TestPanes(t *testing.T) {
	t.Run("[TC-PDAUTO-002] tmux panes are parsed and a session reports its most pressing pane", func(t *testing.T) {
		panes := ParsePanes("$1\t%0\t100\t2\t5\t0\t0\t1784000000\t/tmp/tmux-1000/default\n$1\t%1\tx\t0\t0\t0\t0\t1\t/s\n$2\t%2\t300\t0\t0\t1\t1\t1784000001\t/tmp/tmux-1000/default\n")
		if len(panes) != 2 || panes[0].Session != "$1" || panes[0].PID != 100 || panes[0].CursorY != 5 || !panes[1].Dead || !panes[1].InMode {
			t.Fatalf("panes %+v", panes)
		}
		if got := Strongest([]*protocol.MuxActivity{nil}); got != nil {
			t.Fatal("no pane reported an activity")
		}
		pick := Strongest([]*protocol.MuxActivity{{State: StateProgram}, {State: StateBusy}, nil, {State: StateShell}})
		if pick.State != StateBusy {
			t.Fatalf("picked %s", pick.State)
		}
		if pick := Strongest([]*protocol.MuxActivity{{State: StateShell}, {State: StateProgram}}); pick.State != StateProgram {
			t.Fatalf("a session with a program running read as %s", pick.State)
		}
	})
}
