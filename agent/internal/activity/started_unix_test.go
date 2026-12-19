//go:build linux || darwin

package activity

import (
	"os"
	"os/exec"
	"testing"
	"time"
)

// [TC-PDAGENT-528] A recorded process is found again by its pid and its start together.
func TestStarted(t *testing.T) {
	t.Run("[TC-PDAGENT-528] says when a process started for as long as it runs", func(t *testing.T) {
		cmd := exec.Command("cat")
		input, err := cmd.StdinPipe()
		if err == nil {
			err = cmd.Start()
		}
		if err != nil {
			t.Fatal(err)
		}
		pid := cmd.Process.Pid
		start, err := Started(pid)
		if err != nil || start == "" {
			t.Fatalf("a process that runs started at %q, %v", start, err)
		}
		listed := func() (Proc, bool) {
			procs, ok := Processes()
			if !ok {
				t.Fatal("the process table was not read")
			}
			for _, proc := range procs {
				if proc.PID == pid {
					return proc, true
				}
			}
			return Proc{}, false
		}
		if proc, ok := listed(); !ok || proc.Start != start || proc.Zombie || proc.PPID != os.Getpid() {
			t.Fatalf("the table has it as %+v, %v; it started at %q", proc, ok, start)
		}

		// Ended, and not asked about yet: it has its pid still, and runs no more.
		_ = input.Close()
		now := start
		for wait := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			if now, err = Started(pid); now == "" || time.Now().After(wait) {
				break
			}
		}
		proc, there := listed()
		if now != "" || err != nil || !there || !proc.Zombie || proc.Start != start {
			t.Fatalf("an ended process started at %q, %v; the table has %+v, %v", now, err, proc, there)
		}
		_ = cmd.Wait()
		if now, err = Started(pid); now != "" || err != nil {
			t.Fatalf("a process that is gone started at %q, %v", now, err)
		}
	})
}
