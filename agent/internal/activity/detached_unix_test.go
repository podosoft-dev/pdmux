//go:build !windows

package activity

import (
	"os"
	"os/exec"
	"syscall"
	"testing"
)

func TestDetached(t *testing.T) {
	t.Run("[TC-PDAGENT-499] a session leader with no terminal is detached, this test's own process is not", func(t *testing.T) {
		if Detached(os.Getpid()) {
			t.Fatal("the test process counted as detached")
		}
		if _, ok := Snapshot(); !ok {
			t.Skip("this platform has no process table")
		}
		// setsid with no terminal is what Codex's daemon does.
		cmd := exec.Command("sleep", "30")
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
		if !Detached(cmd.Process.Pid) {
			t.Fatal("a setsid process with no terminal was not detached")
		}
	})
}
