//go:build !windows

package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestSessionCommandWithoutAnAnswer: `pdmux-agent session …` on a host whose engine or tmux
// gives no answer does not say that the session is gone.
func TestSessionCommandWithoutAnAnswer(t *testing.T) {
	run := func(t *testing.T, argv ...string) string {
		t.Helper()
		var stderr bytes.Buffer
		code := Main(context.Background(), append([]string{"session"}, argv...), Deps{Stdin: strings.NewReader("fix the test"), Stdout: &bytes.Buffer{}, Stderr: &stderr})
		if code != exitFailed {
			t.Errorf("%q: exit %d", argv, code)
		}
		return strings.TrimSpace(stderr.String())
	}
	home := func(t *testing.T) (root, configuration string) {
		t.Helper()
		root = t.TempDir()
		t.Setenv("HOME", root)
		t.Setenv("PDMUX_STATE_DIR", filepath.Join(root, "state"))
		configuration = filepath.Join(root, "config.json")
		engines := filepath.Join(root, "engines")
		if err := os.WriteFile(configuration, []byte(`{"sessionRoot":"`+engines+`"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		return engines, configuration
	}

	t.Run("[TC-PDAUTO-640] a session command names an engine that gave no answer", func(t *testing.T) {
		engines, configuration := home(t)
		commands := [][]string{{"terminate", "work"}, {"history", "work"}, {"state", "work"}, {"send", "work"}}
		for _, argv := range commands {
			if got := run(t, append(argv, "--config", configuration)...); got != "SESSION_ENGINE_NOT_RUNNING" {
				t.Errorf("%s without an engine: %s", argv[0], got)
			}
		}
		slot := filepath.Join(engines, "slots", strings.Repeat("a", 24))
		if err := os.MkdirAll(slot, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(slot, "endpoint.json"), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		for _, argv := range commands {
			if got := run(t, append(argv, "--config", configuration)...); got != "SESSION_CONNECTION_LOST" {
				t.Errorf("%s with a silent one: %s", argv[0], got)
			}
		}
	})

	t.Run("[TC-PDAUTO-640] a session command names a tmux that gave no answer", func(t *testing.T) {
		_, configuration := home(t)
		bin := t.TempDir()
		t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
		for _, c := range []struct{ does, want string }{
			{"echo \"can't find session: work\" >&2; exit 1", "SESSION_NOT_FOUND"},
			{"echo \"server exited unexpectedly\" >&2; exit 1", "DISPATCH_FAILED: tmux did not answer"},
			{"kill -9 $$", "DISPATCH_FAILED: tmux did not answer"},
		} {
			if err := os.WriteFile(filepath.Join(bin, "tmux"), []byte("#!/bin/sh\n"+c.does+"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			if got := run(t, "state", "work", "--tmux", "--config", configuration); got != c.want {
				t.Errorf("a tmux that does %q: %s", c.does, got)
			}
		}
	})
}
