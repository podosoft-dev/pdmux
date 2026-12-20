//go:build linux || darwin

package main

import (
	"context"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"github.com/podosoft-dev/pdmux/agent/internal/cli"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// asAgent makes this test binary run as the agent itself (TestMain).
const asAgent = "PDMUX_TEST_AS_AGENT"

// engineProcess is a real `session serve`, with one session whose shell has run script.
func engineProcess(t *testing.T, script string) (engine *exec.Cmd, client *session.Client, shell session.Info) {
	t.Helper()
	// A socket path has a length limit that t.TempDir can pass.
	root, err := os.MkdirTemp("/tmp", "pdx-eng-")
	if err != nil {
		t.Fatal(err)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	engine = exec.Command(self, "session", "serve", "--root", root)
	engine.Env = append(os.Environ(), asAgent+"=1", "HOME="+root, "SHELL=/bin/sh", "TMUX=", "PDMUX_STATE_DIR="+filepath.Join(root, "state"))
	// Started under nohup, this process ignores SIGHUP and gives that to what it starts. A signal
	// with a handler is back at its default in a child.
	hups := make(chan os.Signal, 1)
	signal.Notify(hups, syscall.SIGHUP)
	t.Cleanup(func() { signal.Stop(hups) })
	if err := engine.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = engine.Process.Kill()
		_ = engine.Wait()
		if shell.PID != nil && running(*shell.PID) {
			_ = syscall.Kill(*shell.PID, syscall.SIGKILL)
		}
		_ = os.RemoveAll(root)
	})
	ctx := context.Background()
	client = &session.Client{Root: root, Version: cli.AgentVersion}
	eventually(t, "the engine", func() bool { _, err := client.Request(ctx, session.Request{Action: "ping"}); return err == nil })
	viewer, err := client.Attach(ctx, session.Request{Action: "create", Name: "work", Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(viewer.Close)
	go func() {
		for range viewer.Replies() {
		}
	}()
	shell = viewer.Info
	if err := viewer.Send(session.Request{Action: "input", Data: script + "echo held_$((1+1))\r"}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the shell", func() bool {
		reply, err := client.Request(ctx, session.Request{Action: "history", ID: shell.ID})
		return err == nil && strings.Contains(ansi.Strip(strings.Join(reply.Lines, "\n")), "held_2")
	})
	return engine, client, shell
}

func running(pid int) bool { return syscall.Kill(pid, 0) == nil }

func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if check() {
			return
		}
	}
	t.Fatalf("timed out: %s", what)
}

// stopEngine ends the engine as the system does and returns how long it took.
func stopEngine(t *testing.T, engine *exec.Cmd) time.Duration {
	t.Helper()
	started := time.Now()
	if err := engine.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	_ = engine.Wait()
	return time.Since(started)
}

func TestEngineEndsItsShells(t *testing.T) {
	t.Run("[TC-PDTERM-283] an engine that stops right after a session is closed leaves no shell", func(t *testing.T) {
		engine, client, shell := engineProcess(t, "trap '' TERM HUP; ")
		if _, err := client.Request(context.Background(), session.Request{Action: "terminate", ID: shell.ID}); err != nil {
			t.Fatal(err)
		}
		if !running(*shell.PID) {
			t.Fatal("the shell did not ignore the first signal, so nothing is tested")
		}
		stopEngine(t, engine)
		if running(*shell.PID) {
			t.Fatal("the closed session's shell outlived its engine")
		}
	})

	t.Run("[TC-PDTERM-283] an engine whose shells end with their terminal does not wait", func(t *testing.T) {
		engine, _, shell := engineProcess(t, "trap '' TERM; ")
		took := stopEngine(t, engine)
		if running(*shell.PID) {
			t.Fatal("the shell outlived its engine")
		}
		// Measured 2 ms; the forced end comes after 2 s.
		if took > time.Second {
			t.Fatalf("the engine took %v to stop with nothing to force", took)
		}
	})
}
