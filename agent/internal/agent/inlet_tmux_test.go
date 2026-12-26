//go:build linux

package agent

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
)

// TestInletTmux runs a program that draws Codex's input box in a tmux server of the test's own,
// with real clients, and dispatches as the agent does.
func TestInletTmux(t *testing.T) {
	server := newOwnTmux(t)
	program := codexScript(t, server.root)
	id, _ := server.open(program, filepath.Join(server.root, "read"))
	elsewhere, _ := server.open("cat")
	tellsAlone := server.tellsAlone()
	session := "tmux:" + id
	pane, err := strconv.Atoi(server.run("display-message", "-p", "-t", id, "#{pane_pid}"))
	if err != nil {
		t.Fatal(err)
	}
	paneID := server.run("display-message", "-p", "-t", id, "#{pane_id}")

	store := &activity.HookStore{Dir: filepath.Join(server.root, "activity")}
	a := &Agent{logger: log.New(log.Options{}), activity: activity.NewObserver(activity.Options{Hooks: store}), dispatchSlots: make(chan struct{}, 1)}
	a.inlets.store, a.inlets.askTmux, a.inlets.since = store, askTmux, time.Now().UnixMilli()
	look := func() dispatchLook {
		target := tmuxDispatch{tmux: server.wrapper, observer: a.activity, snapshot: activity.Snapshot, profiles: a.activity.Profiles(), id: id, typing: a.inlets.typing(session)}
		seen, err := target.look(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return seen
	}
	waitUntil(t, "the input box", func() bool { seen := look(); return seen.state() == activity.StateIdle && seen.profile() == "codex" })
	key := look().key

	t.Run("[TC-PDCOORD-346] a helper's terminal is the pane of its session that it runs in", func(t *testing.T) {
		in := func(tmuxID string, above ...int) string {
			found, sure := inletTerminal(t.Context(), protocol.LocalSession{Backend: "tmux", TmuxID: &tmuxID}, above)
			if !sure {
				t.Error("tmux gave no answer")
			}
			return found
		}
		if got := in(id, 1<<30, pane); got != key {
			t.Errorf("%q, want %q", got, key)
		}
		if in(elsewhere, pane) != "" || in(id, os.Getpid()) != "" {
			t.Error("a pane of another session, or none, was taken")
		}
	})

	yes := true
	// The program is a script here, so what runs and its version are told.
	a.inlets.codex = newCodexInlets(store, func() {})
	codex := &a.inlets.codex
	codex.same = func(int, string) bool { return true }
	codex.version = func(context.Context, string) string { return "0.180.0" }
	codex.known = map[string]codexWay{session: {key: key, program: program, home: server.root, thread: inletTalk, pid: pane}}
	waitUntil(t, "Codex's version", func() bool { return codex.newEnough(program) })
	// prompt is what Codex's hook says once a person has sent something.
	prompt := func() {
		t.Helper()
		time.Sleep(2 * time.Millisecond)
		record := saidAt("codex", time.Now().UnixMilli())
		record.PID, record.Boot = pane, activity.BootID()
		if err := store.Write(key, record); err != nil {
			t.Fatal(err)
		}
		time.Sleep(2 * time.Millisecond)
	}
	takes := func() bool { return a.takesPrompts(t.Context(), session, look().activity, a.tmuxOnce(t.Context())) }

	var viewers []int
	a.inlets.viewers = func(string) []int { return viewers }
	attach := func(mine bool, to string) term.Process {
		t.Helper()
		client, err := term.Spawn(term.Spec{File: server.wrapper, Args: []string{"attach-session", "-t", to}, Cols: 80, Rows: 10, ExtraEnv: []string{"TERM=xterm"}})
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			for range client.Output() {
			}
		}()
		if mine {
			viewers = append(viewers, *client.Pid())
			a.inlets.input(session, "", "")
		}
		waitUntil(t, "the client", func() bool {
			return slices.Contains(strings.Fields(server.run("list-clients", "-F", "#{client_pid}")), strconv.Itoa(*client.Pid()))
		})
		return client
	}
	gone := func(client term.Process) {
		t.Helper()
		client.Kill()
		waitUntil(t, "the client to leave", func() bool {
			return !slices.Contains(strings.Fields(server.run("list-clients", "-F", "#{client_pid}")), strconv.Itoa(*client.Pid()))
		})
	}
	viewer := attach(true, id)
	takes() // the first look at the commands
	prompt()
	if !takes() {
		t.Fatal("closed with pdmux's own viewer and a prompt")
	}

	t.Run("[TC-PDCOORD-342] a look says whether the CLI takes prompts, and what a dispatch types closes the way in until the prompt is reported", func(t *testing.T) {
		run := func(action string) *protocol.MuxActivity {
			t.Helper()
			command := protocol.AgentDispatch{CommandID: "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", Backend: "tmux", TmuxID: &id, Action: action, Text: "hello", Submit: true, TimeoutMs: 1500}
			seen, _ := a.runDispatch(t.Context(), command)
			if seen.activity == nil {
				t.Fatalf("%s: not judged", action)
			}
			return seen.activity
		}
		if got := run("screen"); got.TakesPrompts == nil || !*got.TakesPrompts {
			t.Error("a look does not say that it takes prompts")
		}
		if got := run("send"); got.TakesPrompts != nil {
			t.Error("told right after keys")
		}
		handed := protocol.AgentDispatch{CommandID: "one", Backend: "tmux", TmuxID: &id, Action: "send", Text: "not typed", Submit: true, Inlet: &yes, TimeoutMs: 1500}
		_, err := a.runDispatch(t.Context(), handed)
		if code, message := codeOf(err); code != "INLET_GONE" || !strings.Contains(message, "another conversation") {
			t.Errorf("handed over after keys: %s %s", code, message)
		}
		if len(a.inlets.marks.own) == 0 {
			t.Error("the processes that typed are not known")
		}
		if data, _ := os.ReadFile(filepath.Join(server.root, "read")); !strings.Contains(string(data), "hello") || strings.Contains(string(data), "not typed") {
			t.Fatalf("typed %q: this shows nothing", data)
		}
		prompt()
		if !takes() {
			t.Error("closed after the prompt was reported")
		}
		// The prompt is reported before the next look at the commands: its keys are the agent's.
		target := tmuxDispatch{tmux: server.wrapper, observer: a.activity, snapshot: activity.Snapshot, profiles: a.activity.Profiles(), id: id, buffer: "own", typing: a.inlets.typing(session)}
		read := func() string { data, _ := os.ReadFile(filepath.Join(server.root, "read")); return string(data) }
		before, untold := read(), target
		untold.typing = func(int) error { return refuse("X", "not told") }
		for name, err := range map[string]error{
			"press": untold.press(t.Context(), look(), "enter"),
			"paste": untold.write(t.Context(), look(), "text", true, false),
			"write": untold.write(t.Context(), look(), "\r", false, false),
		} {
			if code, _ := codeOf(err); code != "X" {
				t.Errorf("%s with nobody told: %v", name, err)
			}
		}
		if time.Sleep(100 * time.Millisecond); read() != before {
			t.Error("a key was pressed with nobody told")
		}
		if err := target.press(t.Context(), look(), "enter"); err != nil {
			t.Fatal(err)
		}
		if err := target.write(t.Context(), look(), "text", true, false); err != nil {
			t.Fatal(err)
		}
		if err := target.write(t.Context(), look(), "\r", false, false); err != nil {
			t.Fatal(err)
		}
		prompt()
		if !takes() {
			t.Error("closed by the agent's own keys")
		}
	})

	t.Run("[TC-PDCOORD-342] send-keys and paste-buffer from another program close the way in until the next prompt, and a group does not", func(t *testing.T) {
		closed := func(what string) {
			t.Helper()
			if takes() {
				t.Errorf("%s: open", what)
			}
			prompt()
			if !takes() {
				t.Errorf("%s: closed after the next prompt", what)
			}
		}
		server.run("send-keys", "-t", paneID, "x")
		closed("send-keys")
		server.run("send-keys", "-t", id, "Enter")
		closed("send-keys to a session")
		server.run("set-buffer", "-b", "theirs", "x")
		server.run("paste-buffer", "-d", "-b", "theirs", "-t", paneID)
		closed("paste-buffer")
		server.run("send-keys", "-t", server.run("display-message", "-p", "-t", elsewhere, "#{pane_id}"), "x", "Enter")
		if !takes() {
			t.Error("closed by keys to another session")
		}
	})

	// nextSecond passes the second tmux tells a time in.
	nextSecond := func() {
		now := time.Now().Unix()
		waitUntil(t, "the next second", func() bool { return time.Now().Unix() > now })
	}
	press := func(client term.Process) {
		t.Helper()
		nextSecond()
		began := time.Now().Unix()
		if err := client.Write("x"); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "the key", func() bool {
			for _, line := range strings.Split(server.run("list-clients", "-F", "#{client_pid} #{client_activity}"), "\n") {
				if at, ok := strings.CutPrefix(line, fmt.Sprintf("%d ", *client.Pid())); ok {
					return activitySecond(at) >= began
				}
			}
			return false
		})
	}

	t.Run("[TC-PDCOORD-364] a client from outside closes the way in with a key and not by being attached, also in a second session with that window", func(t *testing.T) {
		group := server.run("new-session", "-d", "-P", "-F", "#{session_id}", "-t", id)
		for _, target := range []string{id, group} {
			nextSecond()
			theirs := attach(false, target)
			if !takes() {
				t.Errorf("%s: closed by a client that attached", target)
			}
			press(theirs)
			if takes() {
				t.Errorf("%s: open after its key", target)
			}
			nextSecond()
			prompt()
			if !takes() {
				t.Errorf("%s: closed after the next prompt, with the client attached", target)
			}
			press(theirs)
			gone(theirs)
			if takes() {
				t.Errorf("%s: open after its key, once it left", target)
			}
			nextSecond()
			prompt()
			if !takes() {
				t.Errorf("%s: closed after the prompt that followed it", target)
			}
		}
		server.run("kill-session", "-t", group)
	})

	state := func() string {
		return server.run("list-sessions", "-F", "#{session_id} #{session_attached} #{window_width}x#{window_height} #{session_alerts} #{session_windows}")
	}
	watching := func() bool { return a.inlets.watch.pid() != 0 }

	t.Run("[TC-PDCOORD-363] with no terminal of the server open the way in stays open, and another program's keys still close it", func(t *testing.T) {
		gone(viewer)
		if !takes() {
			t.Error("closed where tmux shows no commands")
		}
		a.inlets.watch.start = watchTmux
		t.Cleanup(a.inlets.watch.end)
		t.Setenv("TERM", "")
		if !takes() {
			t.Fatal("closed under the agent's own means")
		}
		if watching() == tellsAlone {
			t.Fatalf("a client of the agent's own: %v, where tmux tells its commands without one: %v", watching(), tellsAlone)
		}
		server.run("send-keys", "-t", paneID, "x")
		if takes() {
			t.Error("open after keys of another program")
		}
		prompt()
		if !takes() {
			t.Error("closed after the next prompt")
		}
	})

	t.Run("[TC-PDCOORD-365] the agent's own client is not counted, keeps no session alive and leaves with the next terminal or the agent", func(t *testing.T) {
		if tellsAlone {
			t.Skip("this tmux tells its commands with no client attached, so the agent holds none")
		}
		a.inlets.watch.end()
		waitUntil(t, "no client", func() bool { return server.run("list-clients") == "" })
		before := state()
		again := func() {
			t.Helper()
			a.inlets.watch.began = time.Time{}
			if takes(); !watching() {
				t.Fatal("not attached")
			}
		}
		again()
		waitUntil(t, "the same sessions as before", func() bool { return state() == before })
		if group, err := syscall.Getpgid(a.inlets.watch.pid()); err != nil || group != a.inlets.watch.pid() {
			t.Errorf("in the process group %d (%v), where being suspended stops it", group, err)
		}
		// A bell is marked as in a session nobody looks at.
		bell := server.run("new-window", "-d", "-P", "-F", "#{window_index}", "-t", id, "sleep 60")
		server.run("run-shell", "-t", id+":"+bell, `printf '\a' > "#{pane_tty}"`)
		waitUntil(t, "the bell", func() bool { return strings.Contains(state(), bell+"!") })
		server.run("kill-window", "-t", id+":"+bell)

		viewer = attach(true, id)
		takes()
		waitUntil(t, "it to leave", func() bool { return len(strings.Fields(server.run("list-clients", "-F", "#{client_pid}"))) == 1 })
		gone(viewer)

		// Its session ends, and it with it.
		again()
		last := strings.Fields(server.run("list-clients", "-F", "#{session_id}"))[0]
		if last != id {
			t.Fatalf("attached to %s, not to the latest session", last)
		}
		nextSecond()
		extra, _ := server.open("cat")
		client := attach(false, extra)
		gone(client)
		a.inlets.watch.end()
		again()
		if got := server.run("list-clients", "-F", "#{session_id}"); got != extra {
			t.Fatalf("attached to %q, not to the latest session", got)
		}
		server.run("kill-session", "-t", extra)
		waitUntil(t, "it to end with the session", func() bool { return !watching() })

		// The person's hooks for clients do not run for it.
		server.run("set-hook", "-g", "client-attached", "set-option -g @hooked yes")
		a.inlets.watch.began = time.Time{}
		if takes(); watching() || server.run("show-options", "-gqv", "@hooked") != "" {
			t.Error("attached where a hook would run")
		}
		server.run("set-hook", "-gu", "client-attached")
	})

	t.Run("[TC-PDCOORD-365] the client ends with an agent that is killed", func(t *testing.T) {
		agent := exec.Command(os.Args[0], "-test.run=^TestInletWatchHelper$")
		agent.Env = append(os.Environ(), "PDMUX_TEST_WATCH="+id)
		if err := agent.Start(); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "its client", func() bool { return strings.Contains(server.run("list-clients", "-F", "#{client_flags}"), "suspended") })
		_ = agent.Process.Kill()
		_ = agent.Wait()
		waitUntil(t, "its client to end", func() bool { return server.run("list-clients") == "" })
	})
}

// TestInletTmuxAlone is a tmux server as scripts and people leave it, looked at with the agent's
// own client on.
func TestInletTmuxAlone(t *testing.T) {
	// agent is a new one on the state directory of the last.
	agent := func(dir string) *inlets {
		i := &inlets{askTmux: askTmux, since: time.Now().UnixMilli(), keptPath: filepath.Join(dir, tmuxKeptFile)}
		i.watch.start = watchTmux
		t.Cleanup(i.watch.end)
		return i
	}
	open := func(i *inlets, id string, record activity.HookRecord) bool {
		return i.untouched("tmux:"+id, "", func() tmuxSight { return i.lookTmux(t.Context()) }, &protocol.MuxActivity{}, record)
	}
	second := func() { time.Sleep(1100 * time.Millisecond) }

	for _, restarted := range []bool{false, true} {
		t.Run(fmt.Sprintf("[TC-PDCOORD-364] a key of a client that left keeps the way in closed under the agent's own client, agent restarted: %v", restarted), func(t *testing.T) {
			server := newOwnTmux(t)
			id, _ := server.open("cat")
			tellsAlone := server.tellsAlone()
			record := saidAt("codex", time.Now().UnixMilli())
			dir := t.TempDir()
			i := agent(dir)
			second()
			client, err := term.Spawn(term.Spec{File: server.wrapper, Args: []string{"attach-session", "-t", id}, Cols: 80, Rows: 10, ExtraEnv: []string{"TERM=xterm"}})
			if err != nil {
				t.Fatal(err)
			}
			go func() {
				for range client.Output() {
				}
			}()
			waitUntil(t, "the client", func() bool { return server.run("list-clients") != "" })
			if !open(i, id, record) {
				t.Fatal("closed by a client that attached")
			}
			second()
			if err := client.Write("/new\r"); err != nil {
				t.Fatal(err)
			}
			waitUntil(t, "the key", func() bool { return strings.Contains(server.run("capture-pane", "-p", "-t", id), "/new") })
			client.Kill()
			waitUntil(t, "it to leave", func() bool { return server.run("list-clients") == "" })
			if restarted {
				i = agent(dir)
			}
			for n := range 3 {
				if open(i, id, record) {
					t.Errorf("open at look %d", n)
				}
			}
			if own := i.watch.pid() != 0; own == tellsAlone {
				t.Fatalf("a client of the agent's own: %v, where tmux tells its commands without one: %v", own, tellsAlone)
			}
			// Another agent, when tmux tells of the first one's client alone.
			i.watch.end()
			if i = agent(dir); open(i, id, record) {
				t.Error("open for the next agent")
			}
			second()
			if !open(i, id, saidAt("codex", time.Now().UnixMilli())) {
				t.Error("closed after the next event")
			}
		})
	}

	t.Run("[TC-PDCOORD-363] a CLI that scripts started and prompted by the session's name takes messages, whatever goes to another session", func(t *testing.T) {
		server := newOwnTmux(t)
		cli := filepath.Join(server.root, "codex")
		if err := os.WriteFile(cli, []byte("#!/bin/sh\nexec cat\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		server.run("new-session", "-d", "-s", "my chat", "-x", "80", "-y", "10", "sh")
		id := server.run("display-message", "-p", "-t", "my chat:", "#{session_id}")
		tellsAlone := server.tellsAlone()
		server.run("send-keys", "-t", "my chat", cli, "Enter")
		for _, early := range []bool{true, false} {
			// early: the agent looks at the CLI before its first prompt, too.
			i := agent(t.TempDir())
			if early {
				open(i, id, activity.HookRecord{Adapter: "codex"})
			}
			time.Sleep(20 * time.Millisecond)
			server.run("send-keys", "-t", "my chat", "hello", "Enter")
			record := saidAt("codex", time.Now().UnixMilli())
			time.Sleep(20 * time.Millisecond)
			if !open(i, id, record) {
				t.Fatalf("early %v: closed after the prompt was reported", early)
			}
			if own := i.watch.pid() != 0; own == tellsAlone {
				t.Fatalf("a client of the agent's own: %v, where tmux tells its commands without one: %v", own, tellsAlone)
			}
			if early {
				server.run("new-session", "-d", "-s", "busy", "-x", "80", "-y", "10", "cat")
			}
			for range 5 {
				server.run("send-keys", "-t", "busy", "/new", "Enter")
				server.run("send-keys", "-t", "busy:", "Escape")
				_ = exec.Command(server.wrapper, "send-keys", "-t", "gone", "x").Run()
				if !open(i, id, record) {
					t.Fatalf("early %v: closed by keys to another session", early)
				}
			}
			server.run("send-keys", "-t", "my chat", "/new", "Enter")
			if open(i, id, record) {
				t.Errorf("early %v: open after /new", early)
			}
			i.watch.end()
			waitUntil(t, "no client", func() bool { return server.run("list-clients") == "" })
		}
	})
}

// TestInletWatchHelper is the agent that TestInletTmux kills.
func TestInletWatchHelper(t *testing.T) {
	session := os.Getenv("PDMUX_TEST_WATCH")
	if session == "" {
		t.Skip("run by TestInletTmux")
	}
	if watchTmux(t.Context(), session) == nil {
		t.Fatal("not attached")
	}
	time.Sleep(time.Minute)
}
