//go:build linux || darwin

package activity

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// besideHelper is this test's own binary run as a child that waits for its input to close.
func TestBesideHelper(t *testing.T) {
	if os.Getenv("BESIDE_HELPER") == "" {
		t.Skip("a helper of TestProcessBeside")
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func TestProcessBeside(t *testing.T) {
	t.Run("[TC-PDCOORD-333] a program started by its bare name is found with the variables it was given", func(t *testing.T) {
		self, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(self, "-test.run=^TestBesideHelper$")
		cmd.Args[0] = "codex"
		cmd.Env = append(os.Environ(), "BESIDE_HELPER=1", "CODEX_HOME=/srv/other codex", "XCODEX_HOME=/no")
		input, err := cmd.StdinPipe()
		if err == nil {
			err = cmd.Start()
		}
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = input.Close(); _ = cmd.Wait() }()
		pid := cmd.Process.Pid
		// Until the child has become the program, it is a copy of this one.
		for wait := time.Now().Add(10 * time.Second); time.Now().Before(wait); time.Sleep(5 * time.Millisecond) {
			if value, _ := EnvOf(pid, "BESIDE_HELPER"); value != "" {
				break
			}
		}
		want, _ := filepath.EvalSymlinks(self)
		if got, _ := filepath.EvalSymlinks(ProgramOf(pid)); got != want {
			t.Errorf("program %q, want %q", got, want)
		}
		if value, known := EnvOf(pid, "CODEX_HOME"); value != "/srv/other codex" || !known {
			t.Errorf("CODEX_HOME %q, %v", value, known)
		}
		if value, known := EnvOf(pid, "NOT_THERE"); value != "" || !known {
			t.Errorf("a variable it was not given: %q, %v", value, known)
		}
		if _, known := EnvOf(1<<30, "CODEX_HOME"); known || ProgramOf(1<<30) != "" {
			t.Error("a process that is not there was read")
		}

		// The state is the kernel's to change: looked at until it has.
		becomes := func(want bool) bool {
			for wait := time.Now().Add(10 * time.Second); time.Now().Before(wait); time.Sleep(5 * time.Millisecond) {
				if InFront(pid) == want {
					return true
				}
			}
			return false
		}
		_ = syscall.Kill(pid, syscall.SIGSTOP)
		stopped := becomes(false)
		_ = syscall.Kill(pid, syscall.SIGCONT)
		if !stopped {
			t.Error("a stopped process was said to be in front")
		}
	})

	t.Run("[TC-PDCOORD-332] a job behind another one of its shell does not have the terminal", func(t *testing.T) {
		for _, c := range []struct {
			pgid, front int
			stopped     bool
			want        bool
		}{{7, 7, false, true}, {7, 9, false, false}, {7, 0, false, true}, {7, -1, false, true}, {7, 7, true, false}} {
			if got := inFront(c.pgid, c.front, c.stopped); got != c.want {
				t.Errorf("%+v: %v", c, got)
			}
		}
	})
}
