//go:build linux || darwin

package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/jobs"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// TestMain makes this binary the agent's own for what the agent starts of itself: a job's
// supervisor, and the process that becomes the job's command.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == jobs.Argument {
		os.Exit(run(os.Args[1:]))
	}
	if os.Getenv(asAgent) != "" {
		os.Exit(run(os.Args[1:]))
	}
	os.Exit(m.Run())
}

// [TC-PDAGENT-529] The agent's own entry is the supervisor. The store's specs run the
// supervisor directly; this one goes through main, whose context ends with the SIGTERM
// that is the supervisor's order to end the job.
func TestJobSupervisorEntry(t *testing.T) {
	t.Run("[TC-PDAGENT-529] the agent's binary starts a job and ends it when told", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("PDMUX_STATE_DIR", filepath.Join(home, "state"))
		t.Setenv("PDMUX_CONFIG", filepath.Join(home, "agent.json"))
		// The embedded agent's flag makes main read its standard input, which is the job here.
		t.Setenv("PDMUX_DESKTOP_AGENT", "1")
		self, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		store := jobs.Open(filepath.Join(home, "state", "jobs"), self)
		store.Own("0b0b0b0b-0000-4000-8000-000000000001")
		input := "on\n"
		const id = "8c6f1c5e-63a5-4c1c-9f0e-2b1f0a7d9e11"
		refused := store.Start(context.Background(), jobs.Spec{
			ID: id, Command: "/bin/sh", Args: []string{"-c", "trap '' TERM; cat; (trap - TERM; exec sleep 300)"},
			Cwd: home, Env: []string{"PATH=" + os.Getenv("PATH")}, Timeout: time.Minute, Stdin: &input,
		})
		if refused != nil {
			t.Fatalf("refused: %+v", *refused)
		}
		for wait := time.Now().Add(10 * time.Second); time.Now().Before(wait); time.Sleep(20 * time.Millisecond) {
			if stdout, _, _ := store.Output(id); stdout == "on\n" {
				break
			}
		}
		// The shell ignores the order and its child does not: the job ends when that one does.
		if !store.Stop(context.Background(), id) {
			t.Fatalf("not stopped: %+v", store.Look(id))
		}
		if got := store.Look(id); got.State != protocol.JobStopped || got.ExitCode == nil {
			t.Fatalf("the end is %+v", got)
		}
	})
}
