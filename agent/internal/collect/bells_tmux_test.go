//go:build !windows

package collect

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestTmuxBellFlagsLive(t *testing.T) {
	t.Run("[TC-PDAGENT-156] a real tmux flags a bell in a session nobody is attached to", func(t *testing.T) {
		binary, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("tmux is required for this test")
		}
		// A server of this test's own: TMUX emptied so tmux falls back to
		// TMUX_TMPDIR, which only this test uses. The user's server is never named.
		root, err := os.MkdirTemp("/tmp", "pdmux-bells-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(root) })
		t.Setenv("TMUX", "")
		t.Setenv("TMUX_TMPDIR", root)
		socket := filepath.Join(root, fmt.Sprintf("tmux-%d", os.Getuid()), "default")
		if err := os.MkdirAll(filepath.Dir(socket), 0o700); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
		run := func(args ...string) {
			t.Helper()
			if output, err := exec.Command(binary, append([]string{"-S", socket, "-f", "/dev/null"}, args...)...).CombinedOutput(); err != nil {
				t.Fatalf("tmux %v: %v %s", args, err, output)
			}
		}
		run("new-session", "-d", "-s", "bells", "-x", "80", "-y", "24", "sh")
		if reading := ReadSessions(t.Context(), 4000); len(reading.Bells) != 0 || len(reading.Sessions) != 1 {
			t.Fatalf("before the bell: %+v", reading)
		}
		run("send-keys", "-t", "bells", "printf '\\a'", "Enter")
		deadline := time.Now().Add(5 * time.Second)
		for {
			reading := ReadSessions(t.Context(), 4000)
			if id := reading.Sessions[0].TmuxID; id != nil && len(reading.Bells[*id]) == 1 && reading.Bells[*id][0] == "0" {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("no bell flag: %+v", reading.Bells)
			}
			time.Sleep(50 * time.Millisecond)
		}
	})
}
