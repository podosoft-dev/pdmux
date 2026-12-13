//go:build linux

package agent

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

func TestTmuxKeys(t *testing.T) {
	t.Run("[TC-PDAUTO-030] tmux presses each key by its tmux name, and a plain character literally", func(t *testing.T) {
		binary, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("tmux is required for this test")
		}
		// A server of this test's own, named by its socket path everywhere: the
		// wrapper is the tmux the dispatch runs, so it never reaches another server.
		root, err := os.MkdirTemp("/tmp", "pdmux-keys-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(root) })
		t.Setenv("TMUX", "")
		socket := filepath.Join(root, "s")
		wrapper := filepath.Join(root, "tmux")
		script := fmt.Sprintf("#!/bin/sh\nexec %q -S %q -f /dev/null \"$@\"\n", binary, socket)
		if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
		// The pane asks for application cursor keys, which tmux honours for a key
		// it presses by name, then echoes every byte it reads, control bytes made
		// visible.
		if output, err := exec.Command(wrapper, "new-session", "-d", "-s", "keys", "-x", "80", "-y", "10", "printf '\\033[?1h'; stty raw -echo; exec cat -vT").CombinedOutput(); err != nil {
			t.Fatalf("tmux: %v %s", err, output)
		}
		idOut, err := exec.Command(wrapper, "display-message", "-p", "-t", "keys", "#{session_id}").Output()
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		target := tmuxDispatch{tmux: wrapper, observer: activity.NewObserver(activity.Options{}), snapshot: activity.Snapshot, id: strings.TrimSpace(string(idOut))}
		capture := func() string {
			out, _ := exec.Command(wrapper, "capture-pane", "-p", "-t", "keys").Output()
			return strings.TrimSpace(string(out))
		}
		var seen dispatchLook
		deadline := time.Now().Add(5 * time.Second)
		for {
			seen, err = target.look(ctx)
			// Wait until cat, not the shell running stty, owns the pane.
			if err == nil && seen.pgid > 0 && seen.activity != nil && seen.activity.Program != nil && *seen.activity.Program == "cat" {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("the pane did not settle: %+v %v", seen.activity, err)
			}
			time.Sleep(50 * time.Millisecond)
		}
		for _, key := range []string{"escape", "down", "1", "y", "ctrl-c", "backtab", "tab", "space", "backspace", "n"} {
			if err := target.press(ctx, seen, key); err != nil {
				t.Fatalf("%s: %v", key, err)
			}
		}
		want := "^[^[OB1y^C^[[Z^I ^?n"
		for capture() != want {
			if time.Now().After(deadline.Add(5 * time.Second)) {
				t.Fatalf("pane shows %q, want %q", capture(), want)
			}
			time.Sleep(50 * time.Millisecond)
		}
		if err := target.press(ctx, seen, "f13"); err == nil {
			t.Fatal("an unknown key was pressed")
		}
	})
}
