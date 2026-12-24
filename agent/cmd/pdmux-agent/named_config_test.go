//go:build !windows

package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/cli"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// The real binary on a machine which already has an agent: its user file names a server,
// and the spec counts who dials it.
func TestNamedConfigBinary(t *testing.T) {
	// Short, for the engine's socket.
	directory, err := os.MkdirTemp("/tmp", "pdmux-named-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(directory)
	binary := buildAgent(t, directory)
	var dials atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		dials.Add(1)
		http.Error(w, "not this one", http.StatusUnauthorized)
	}))
	defer server.Close()

	home, tmux, empty := filepath.Join(directory, "home"), filepath.Join(directory, "tmux"), filepath.Join(directory, "path")
	user := filepath.Join(home, ".config", "pdmux")
	for _, path := range []string{user, tmux, empty} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// ⚠ WRITTEN BEFORE ANYTHING RUNS. A build that goes on past a missing path stops at this
	// file, and never reaches the config of the machine the spec runs on.
	document := `{"server":"` + server.URL + `","token":"the-first-agent","hooks":false,"serviceRepair":false,"dispatch":false}`
	if err := os.WriteFile(filepath.Join(user, "agent.json"), []byte(document), 0o600); err != nil {
		t.Fatal(err)
	}
	env := []string{"HOME=" + home, "PATH=" + empty, "SHELL=/bin/sh", "TMUX_TMPDIR=" + tmux,
		"PDMUX_STATE_DIR=" + filepath.Join(directory, "state")}
	missing := filepath.Join(directory, "no.json")

	t.Run("[TC-PDAGENT-620] a missing path never reaches the server of the user's file", func(t *testing.T) {
		for _, byFlag := range []bool{true, false} {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			command := exec.CommandContext(ctx, binary, "run")
			command.Env = env
			if byFlag {
				command.Args = append(command.Args, "--config", missing)
			} else {
				command.Env = append(env[:len(env):len(env)], "PDMUX_CONFIG="+missing)
			}
			output, err := command.CombinedOutput()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 2 || !strings.Contains(string(output), missing) {
				t.Fatalf("byFlag=%v: %v\n%s", byFlag, err, output)
			}
		}
		if n := dials.Load(); n != 0 {
			t.Fatalf("the first agent's server was dialled %d times", n)
		}
	})

	t.Run("[TC-PDAGENT-617] the engine's serve starts beside a PDMUX_CONFIG that is not there", func(t *testing.T) {
		root := filepath.Join(directory, "engine")
		serve := exec.Command(binary, "session", "serve", "--root", root)
		serve.Env = append(env[:len(env):len(env)], "PDMUX_CONFIG="+missing)
		if err := serve.Start(); err != nil {
			t.Fatal(err)
		}
		exited := make(chan struct{})
		go func() { _ = serve.Wait(); close(exited) }()
		client := &session.Client{Root: root, Executable: binary, Version: cli.AgentVersion}
		defer func() { stopEngines(client); _ = serve.Process.Kill(); <-exited }()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		eventuallyTrue(t, "the engine answers", func() bool {
			_, err := client.Request(ctx, session.Request{Action: "ping"})
			return err == nil
		})
	})
}
