//go:build linux || darwin

package cli

import (
	"bufio"
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// insideCLI stands in for Claude Code: a program named claude that runs its hooks as
// children, and, in the middle of its turn, the one at $INNER.
const insideCLI = `#!/bin/sh
record() { "$SPEC" -test.run='^TestHookInsideRecord$' > "$OUT/$1"; }
hook() { printf '{"hook_event_name":"%s","session_id":"%s"%s}' "$1" "$NAME" "$2" | "$SPEC" -test.run='^TestHookInside$' >> "$OUT/$NAME-$1" 2>&1; }
hook SessionStart ',"source":"startup"'
hook UserPromptSubmit ',"prompt":"hi"'
hook PreToolUse ',"tool_name":"Bash","tool_use_id":"c1","tool_input":{"command":"claude -p"}'
record "record-in-$NAME"
if [ -n "$INNER" ]; then
	echo 2 > "$OUT/unread"
	(NAME=inner; program=$INNER; INNER=; export NAME INNER; "$program" -p hi)
	record record-after-inner
	hook PostToolUse ',"tool_name":"Bash","tool_use_id":"c1","tool_input":{"command":"claude -p"}'
	hook Stop
	hook UserPromptSubmit ',"prompt":"again"'
fi
hook SessionEnd
`

// The helpers below run in the test's own binary, started by insideCLI.
func helperDeps(stdout *os.File) Deps {
	return Deps{Stdin: os.Stdin, Stdout: stdout, Stderr: stdout, LocalAsk: func(context.Context, string, local.Request) (local.Response, error) {
		data, _ := os.ReadFile(filepath.Join(os.Getenv("OUT"), "unread"))
		unread, newest := 1, "2026-12-19T00:00:01Z"
		if strings.TrimSpace(string(data)) == "2" {
			unread, newest = 2, "2026-12-19T00:00:02Z"
		}
		return local.Response{Code: "ok", NoteList: &protocol.LocalNoteListResult{Notes: []protocol.LocalNote{}, Unread: unread, More: unread, NewestAt: &newest}}, nil
	}}
}

func TestHookInsideRecord(t *testing.T) {
	if os.Getenv("SPEC") == "" {
		t.Skip("a helper of TestHookInside")
	}
	key, _ := activity.KeyFromEnv(os.Getenv)
	record, ok := (&activity.HookStore{Dir: activity.DefaultHookDir()}).Read(key)
	if !ok {
		record.State = "none"
	}
	_, _ = os.Stdout.WriteString(record.State + " " + record.Conversation + "\n")
	os.Exit(0)
}

func TestHookInside(t *testing.T) {
	if os.Getenv("SPEC") != "" {
		os.Exit(Main(context.Background(), []string{"hook", "claude"}, helperDeps(os.Stdout)))
	}
	root := t.TempDir()
	out, outer, inner := filepath.Join(root, "out"), filepath.Join(root, "outer", "claude"), filepath.Join(root, "inner", "claude")
	for _, dir := range []string{out, filepath.Dir(outer), filepath.Dir(inner), filepath.Join(root, "home")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{outer, inner} {
		if err := os.WriteFile(path, []byte(insideCLI), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	run := func(t *testing.T, program string, env ...string) {
		t.Helper()
		command := exec.Command(program)
		command.Env = append([]string{"HOME=" + filepath.Join(root, "home"), "PATH=" + os.Getenv("PATH"), "OUT=" + out, "SPEC=" + os.Args[0]}, env...)
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("%v %s", err, output)
		}
	}
	printed := func(name string) string {
		data, _ := os.ReadFile(filepath.Join(out, name))
		return strings.TrimSpace(string(data))
	}
	const session = "PDMUX_SESSION_ID=33333333-3333-4333-8333-333333333333"
	run(t, outer, "NAME=outer", "INNER="+inner, session)
	if _, err := os.Stat(filepath.Join(out, "inner-SessionEnd")); err != nil || printed("inner-SessionEnd") != "" {
		t.Fatalf("the inner CLI did not run its hooks: %v %q", err, printed("inner-SessionEnd"))
	}

	t.Run("[TC-PDAGENT-542] the record stays the conversation's while a CLI it runs works, and after that one ended", func(t *testing.T) {
		for _, when := range []string{"record-in-outer", "record-in-inner", "record-after-inner"} {
			if got := printed(when); got != "busy outer" {
				t.Errorf("%s: the record says %q, want busy outer", when, got)
			}
		}
	})
	t.Run("[TC-PDAGENT-543] it is not told of the conversation's notes, and the conversation still is", func(t *testing.T) {
		for _, event := range []string{"SessionStart", "UserPromptSubmit"} {
			if got := printed("inner-" + event); got != "" {
				t.Errorf("the inner CLI was told on %s: %s", event, got)
			}
		}
		if got := printed("outer-SessionStart"); !strings.Contains(got, "1 note is waiting") {
			t.Errorf("the conversation was told %q at its start", got)
		}
		if got := printed("outer-UserPromptSubmit"); strings.Count(got, "2 notes are waiting") != 1 {
			t.Errorf("the conversation was told %q after the inner CLI", got)
		}
	})
	t.Run("[TC-PDAGENT-542] the record goes when the conversation itself ends, and that of a CLI alone in its session with it", func(t *testing.T) {
		store := &activity.HookStore{Dir: hookDirUnder(t, filepath.Join(root, "home"))}
		key := activity.NativeKey("33333333-3333-4333-8333-333333333333")
		if record, ok := store.Read(key); ok {
			t.Errorf("left %+v", record)
		}
		if mark := store.ReadNoteMark(key); mark != (activity.NoteMark{}) {
			t.Errorf("left %+v", mark)
		}
	})
}

// hookDirUnder is where hooks of the account at home record.
func hookDirUnder(t *testing.T, home string) string {
	t.Helper()
	t.Setenv("HOME", home)
	return activity.DefaultHookDir()
}

func TestHookEndOfAnother(t *testing.T) {
	const key = "n-44444444-4444-4444-8444-444444444444"
	end := func(t *testing.T, holder, ending int) bool {
		t.Helper()
		store := &activity.HookStore{Dir: hookDirUnder(t, t.TempDir())}
		if err := store.Write(key, activity.HookRecord{Adapter: "claude", State: activity.StateIdle, Event: "Stop", At: 1_000, PID: holder, Boot: activity.BootID()}); err != nil {
			t.Fatal(err)
		}
		if err := store.WriteNoteMark(key, activity.NoteMark{Unread: 1, AskedAt: 1_000}); err != nil {
			t.Fatal(err)
		}
		found := hookCLIProcess
		defer func() { hookCLIProcess = found }()
		hookCLIProcess = func(string) (int, bool) { return ending, ending > 0 }
		deps := Deps{Stdin: strings.NewReader(`{"hook_event_name":"SessionEnd","session_id":"s"}`), Stdout: &bytes.Buffer{}, Stderr: &bytes.Buffer{}, Env: map[string]string{"PDMUX_SESSION_ID": strings.TrimPrefix(key, "n-")}}
		if code := Main(context.Background(), []string{"hook", "claude"}, deps); code != 0 {
			t.Fatalf("exit %d", code)
		}
		_, kept := store.Read(key)
		if marked := store.ReadNoteMark(key) != (activity.NoteMark{}); marked != kept {
			t.Errorf("the record kept %v, its note mark %v", kept, marked)
		}
		return kept
	}
	gone := exec.Command("true")
	if err := gone.Run(); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name           string
		holder, ending int
		kept           bool
	}{
		{"its own record goes", os.Getpid(), os.Getpid(), false},
		{"the record of another that runs stays", os.Getpid(), gone.Process.Pid, true},
		{"the record of another that runs stays when the hook cannot tell its CLI", os.Getpid(), 0, true},
		{"the record of one that is gone goes", gone.Process.Pid, os.Getpid(), false},
	} {
		t.Run("[TC-PDAGENT-542] at a CLI's end "+c.name, func(t *testing.T) {
			if kept := end(t, c.holder, c.ending); kept != c.kept {
				t.Errorf("kept %v, want %v", kept, c.kept)
			}
		})
	}
}

func TestHookOutside(t *testing.T) {
	t.Run("[TC-PDAGENT-544] outside tmux and pdmux every event of claude -p leaves nothing, prints nothing and asks nothing", func(t *testing.T) {
		home := t.TempDir()
		dir := hookDirUnder(t, home)
		found := hookCLIProcess
		t.Cleanup(func() { hookCLIProcess = found })
		hookCLIProcess = func(string) (int, bool) { return os.Getpid(), true }
		for _, env := range []map[string]string{{}, {"TMUX": "/tmp/tmux-1000/default,1,0"}, {"TMUX_PANE": "%1"}, {"PDMUX_SESSION_ID": ""}} {
			for _, event := range []string{"SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "PermissionRequest", "Stop", "SessionEnd"} {
				var stdout bytes.Buffer
				payload := `{"hook_event_name":"` + event + `","session_id":"s","source":"startup","prompt":"hi","tool_name":"Bash","tool_use_id":"c1","tool_input":{"command":"ls"}}`
				deps := Deps{Stdin: strings.NewReader(payload), Stdout: &stdout, Stderr: &stdout, Env: env, Home: home, LocalAsk: func(context.Context, string, local.Request) (local.Response, error) {
					t.Errorf("%s asked the agent", event)
					return local.Response{}, local.ErrUnreachable
				}}
				if code := Main(context.Background(), []string{"hook", "claude"}, deps); code != 0 || stdout.Len() != 0 {
					t.Errorf("%s: exit %d, printed %q", event, code, stdout.String())
				}
			}
		}
		if entries, err := os.ReadDir(home); err != nil || len(entries) != 0 {
			t.Errorf("left %v in the home (%v); the hooks' folder is %s", entries, err, dir)
		}
	})
}

// TestHookInsideItsOwnShell: the record a CLI left names a process by its number, and that
// number can be a shell's by now.
func TestHookInsideItsOwnShell(t *testing.T) {
	root := t.TempDir()
	for name, inside := range map[string]bool{"shell": false, "claude": true} {
		t.Run("[TC-PDAGENT-542] what runs under a program named "+name+" is inside another AI CLI only when that is one", func(t *testing.T) {
			path := filepath.Join(root, name)
			if err := os.WriteFile(path, []byte("#!/bin/bash\nsleep 30 &\necho $!\nread -r _\nkill $!\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			command := exec.Command(path)
			stdin, err := command.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			stdout, err := command.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := command.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = stdin.Close(); _ = command.Wait() })
			line, err := bufio.NewReader(stdout).ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			pid, err := strconv.Atoi(strings.TrimSpace(line))
			if err != nil {
				t.Fatal(err)
			}
			store, key := &activity.HookStore{Dir: filepath.Join(root, name+"-activity")}, activity.NativeKey("44444444-4444-4444-8444-444444444444")
			if err := store.Write(key, activity.HookRecord{Adapter: "claude", State: activity.StateBusy, Event: "PreToolUse", PID: command.Process.Pid, Boot: activity.BootID(), At: time.Now().UnixMilli()}); err != nil {
				t.Fatal(err)
			}
			if got := hookCLIInside(store, key, pid); got != inside {
				t.Errorf("inside %v, want %v", got, inside)
			}
		})
	}
}
