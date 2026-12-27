//go:build !windows

package agent

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// ownTmux is a tmux server of the test's own on a socket in root. It is the only tmux on
// PATH, so a dispatch, which finds tmux by name, reaches it and no other.
type ownTmux struct {
	t                     *testing.T
	root, binary, wrapper string
}

func newOwnTmux(t *testing.T) ownTmux {
	t.Helper()
	binary, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux is required for this test")
	}
	root, err := os.MkdirTemp("/tmp", "pdmux-same-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	t.Setenv("TMUX", "")
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	server := ownTmux{t: t, root: root, binary: binary, wrapper: filepath.Join(bin, "tmux")}
	server.script(`exec ` + server.command() + ` "$@"`)
	// Draws Claude Code's empty input box and keeps every byte it reads. Written before any
	// session: a program that runs cannot be written.
	rule := strings.Repeat("─", 40)
	box := "#!/bin/sh\nstty raw -echo\n" +
		`printf '\033[2J\033[H` + rule + `\r\n❯\302\240\r\n` + rule + `\033[2;3H'` + "\ncat > \"$1\"\n"
	if err := os.WriteFile(server.box(), []byte(fakeCLI(box)), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Cleanup(func() { _ = exec.Command(binary, "-S", filepath.Join(root, "s"), "kill-server").Run() })
	return server
}

func (s ownTmux) command() string {
	return fmt.Sprintf("%q -S %q -f /dev/null", s.binary, filepath.Join(s.root, "s"))
}

// script writes the program named tmux.
func (s ownTmux) script(body string) {
	s.t.Helper()
	if err := os.WriteFile(s.wrapper, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		s.t.Fatal(err)
	}
}

func (s ownTmux) run(args ...string) string {
	s.t.Helper()
	output, err := exec.Command(s.wrapper, args...).CombinedOutput()
	if err != nil {
		s.t.Fatalf("tmux %q: %v %s", args, err, output)
	}
	return strings.TrimSpace(string(output))
}

// open starts a session that runs argv, and answers its id and when tmux created it.
func (s ownTmux) open(argv ...string) (string, int64) {
	s.t.Helper()
	id, created, _ := strings.Cut(s.run(append([]string{"new-session", "-d", "-P", "-F", "#{session_id} #{session_created}", "-x", "80", "-y", "10"}, argv...)...), " ")
	at, err := strconv.ParseInt(created, 10, 64)
	if err != nil {
		s.t.Fatalf("tmux created the session at %q", created)
	}
	return id, at
}

// tellsAlone is whether this tmux shows the commands it ran while no client is attached: 3.6 does
// and 3.4 does not. Where it does, the agent never needs a client of its own (inlet_watch.go).
// Asked while no client is attached and a session runs.
func (s ownTmux) tellsAlone() bool {
	s.t.Helper()
	if clients := s.run("list-clients"); clients != "" {
		s.t.Fatalf("clients are attached: %s", clients)
	}
	told, _ := exec.Command(s.wrapper, "show-messages").Output()
	return len(told) > 0
}

// again ends the server and opens argv on a new one in a later second, under the id the
// session before had.
func (s ownTmux) again(id string, created int64, argv ...string) int64 {
	s.t.Helper()
	server, err := strconv.Atoi(s.run("display-message", "-p", "#{pid}"))
	if err != nil || server <= 0 {
		s.t.Fatalf("server pid: %v", err)
	}
	s.run("kill-server")
	// kill-server answers before the server has exited, and a client that reaches it
	// then fails.
	waitUntil(s.t, "the first server to exit", func() bool { return syscall.Kill(server, 0) != nil })
	waitUntil(s.t, "the next second", func() bool { return time.Now().Unix() > created })
	next, at := s.open(argv...)
	if next != id || at == created {
		s.t.Fatalf("the session is %s created at %d, the one before %s at %d: this tests no id used again", next, at, id, created)
	}
	return at
}

// box is the path of the program named claude.
func (s ownTmux) box() string { return filepath.Join(s.root, "claude") }

// boxProgram is a command that runs the box, which keeps what it reads in the file read. Its
// shell has job control, so the program has the terminal to itself.
func (s ownTmux) boxProgram(read string) []string {
	return []string{"bash", "--norc", "--noprofile", "-c", fmt.Sprintf("set -m; '%s' '%s'; true", s.box(), read)}
}

func TestSameSession(t *testing.T) {
	const commandID = "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f"
	contents := func(path string) string { data, _ := os.ReadFile(path); return string(data) }
	// A text that goes in has long arrived by then.
	settled := func() { time.Sleep(300 * time.Millisecond) }

	t.Run("[TC-PDAUTO-573] a prompt goes only into the session created when the server says, whatever has its id now", func(t *testing.T) {
		server := newOwnTmux(t)
		observer := activity.NewObserver(activity.Options{})
		first, second := filepath.Join(server.root, "first"), filepath.Join(server.root, "second")
		id, old := server.open(server.boxProgram(first)...)
		created := server.again(id, old, server.boxProgram(second)...)
		ctx := context.Background()
		looks := tmuxDispatch{tmux: server.wrapper, observer: observer, snapshot: activity.Snapshot, profiles: observer.Profiles(), id: id}
		waitUntil(t, "the input box", func() bool {
			seen, err := looks.look(ctx)
			return err == nil && seen.state() == activity.StateIdle && seen.profile() == "claude" && seen.pgid > 0
		})
		dispatch := func(action, text string, at *int64) protocol.DispatchResult {
			command := protocol.AgentDispatch{CommandID: commandID, Backend: "tmux", TmuxID: &id, SessionCreatedAt: at, Action: action, Text: text, Submit: true, PermissionMode: "default", TimeoutMs: 1500}
			switch action {
			case "start":
				command.Program = ptr("claude")
			case "keys":
				command.Keys = []string{"1"}
			}
			return Dispatch(ctx, observer, nil, command, nil)
		}
		for _, action := range []string{"send", "start", "keys", "interrupt", "screen"} {
			if got := dispatch(action, "old "+action, &old); got.Code != "SESSION_MAY_BE_ANOTHER" || got.Message == "" || len(got.Lines) != 0 {
				t.Errorf("%s for the session before answered %q (%s) with %d rows", action, got.Code, got.Message, len(got.Lines))
			}
		}
		// A tmux that does not say when: the variable it does not know prints nothing.
		server.script(`for a; do shift; case "$a" in *session_created*) a="#{pane_id} #{no_such_variable}";; esac; set -- "$@" "$a"; done; exec ` + server.command() + ` "$@"`)
		if got := dispatch("send", "unreadable", &created); got.Code != "SESSION_MAY_BE_ANOTHER" {
			t.Errorf("a time tmux does not say answered %q (%s)", got.Code, got.Message)
		}
		server.script(`exec ` + server.command() + ` "$@"`)
		settled()
		if got := contents(second); got != "" {
			t.Fatalf("the session that has the id now read %q", got)
		}
		// The program shows no text it reads, so a prompt that went in is not confirmed.
		if got := dispatch("send", "same time", &created); got.Code == "SESSION_MAY_BE_ANOTHER" {
			t.Errorf("the session's own time answered %q (%s)", got.Code, got.Message)
		}
		waitUntil(t, "the prompt with the session's own time", func() bool { return contents(second) == "same time" })
		if got := dispatch("send", ", no time", nil); got.Code == "SESSION_MAY_BE_ANOTHER" {
			t.Errorf("no time answered %q (%s)", got.Code, got.Message)
		}
		waitUntil(t, "the prompt without a time", func() bool { return contents(second) == "same time, no time" })
	})

	t.Run("[TC-PDAUTO-573] a session that becomes another between two parts gets neither the text nor the Enter", func(t *testing.T) {
		server := newOwnTmux(t)
		observer := activity.NewObserver(activity.Options{})
		read := func(run string) string { return filepath.Join(server.root, run) }
		id, created := server.open(server.boxProgram(read("a"))...)
		ctx := context.Background()
		target := func() tmuxDispatch {
			return tmuxDispatch{tmux: server.wrapper, observer: observer, snapshot: activity.Snapshot, profiles: observer.Profiles(), id: id, buffer: "parts", made: &sessionMade{at: created}}
		}
		look := func(target tmuxDispatch) (seen dispatchLook) {
			waitUntil(t, "the input box", func() bool {
				var err error
				seen, err = target.look(ctx)
				return err == nil && seen.state() == activity.StateIdle && seen.pgid > 0
			})
			return seen
		}
		refused := func(err error, want string) {
			t.Helper()
			if err == nil {
				t.Fatalf("it was typed, want %s", want)
			}
			if code, message := codeOf(err); code != want {
				t.Errorf("answered %s (%s), want %s", code, message, want)
			}
		}
		// Nothing typed yet: the caller may send it again.
		before := target()
		seen := look(before)
		created = server.again(id, created, server.boxProgram(read("b"))...)
		refused(before.write(ctx, seen, "hello", true, true), "SESSION_MAY_BE_ANOTHER")
		refused(before.press(ctx, seen, "1"), "SESSION_MAY_BE_ANOTHER")
		// The text went in: the session that has it is gone, and the answer does not say
		// that nothing was typed.
		after := target()
		seen = look(after)
		if err := after.write(ctx, seen, "hello", true, true); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "the text", func() bool { return contents(read("b")) == "hello" })
		created = server.again(id, created, server.boxProgram(read("c"))...)
		refused(after.write(ctx, seen, "\r", false, false), "SESSION_NOT_FOUND")
		_, err := after.look(ctx)
		refused(err, "SESSION_NOT_FOUND")
		look(target())
		settled()
		if got := contents(read("c")); got != "" {
			t.Fatalf("the session that has the id now read %q", got)
		}
	})

	t.Run("[TC-PDAUTO-573] a start leaves the half-typed line of the session that has the id now", func(t *testing.T) {
		server := newOwnTmux(t)
		observer := activity.NewObserver(activity.Options{})
		if err := os.WriteFile(filepath.Join(server.root, "bin", "claude"), []byte("#!/bin/sh\necho run >> '"+server.root+"/runs'\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		shell := []string{"env", "PS1=$ ", "BASH_SILENCE_DEPRECATION_WARNING=1", "bash", "--norc", "--noprofile", "-i"}
		id, old := server.open(shell...)
		created := server.again(id, old, shell...)
		screen := func() string { return server.run("capture-pane", "-p", "-t", id) }
		waitUntil(t, "the prompt", func() bool { return screen() == "$" })
		server.run("send-keys", "-t", id, "-l", "half a command")
		waitUntil(t, "the half-typed line", func() bool { return screen() == "$ half a command" })
		start := func(at *int64) protocol.DispatchResult {
			return Dispatch(context.Background(), observer, nil, protocol.AgentDispatch{CommandID: commandID, Backend: "tmux", TmuxID: &id, SessionCreatedAt: at, Action: "start", Program: ptr("claude"), PermissionMode: "default", TimeoutMs: 3000}, nil)
		}
		if got := start(&old); got.Code != "SESSION_MAY_BE_ANOTHER" {
			t.Errorf("the start answered %q (%s)", got.Code, got.Message)
		}
		settled()
		if got := screen(); got != "$ half a command" || contents(filepath.Join(server.root, "runs")) != "" {
			t.Fatalf("the session that has the id now shows %q", got)
		}
		// The same start with the session's own time clears the line and runs the CLI, which
		// ends at once here.
		if got := start(&created); got.Code == "SESSION_MAY_BE_ANOTHER" {
			t.Errorf("the session's own time answered %q (%s)", got.Code, got.Message)
		}
		waitUntil(t, "the CLI to run", func() bool { return contents(filepath.Join(server.root, "runs")) == "run\n" })
	})
}
