//go:build unix

package sys

import (
	"context"
	"testing"
	"time"
)

// A command that starts something in the background and ends is over when it ends, whatever the
// thing it left behind does with the output it inherited.
func TestABackgroundProcessDoesNotChangeTheExitCode(t *testing.T) {
	cases := []struct {
		name, script string
		timeoutMs    int
		code         int
		timedOut     bool
	}{
		{"zero, with the output still held", "sleep 3 & echo started; exit 0", 20_000, 0, false},
		{"zero, just before its time limit", "sleep 4 & echo started; sleep 0.5; exit 0", 1_000, 0, false},
		{"another code, with the output still held", "sleep 3 & echo started; exit 75", 20_000, 75, false},
		{"killed by a signal", "sleep 3 & echo started; kill -KILL $$", 20_000, -1, false},
		{"stopped at its time limit", "sleep 5 & echo started; wait", 500, -1, true},
	}
	t.Run("[TC-PDAGENT-532] a command that leaves a process behind ends with its own code", func(t *testing.T) {
		for _, one := range cases {
			t.Run(one.name, func(t *testing.T) {
				t.Parallel()
				at := time.Now()
				got := Run(context.Background(), "sh", []string{"-c", one.script}, Options{TimeoutMs: one.timeoutMs})
				if got.Code != one.code || got.TimedOut != one.timedOut || got.Stdout != "started\n" {
					t.Fatalf("code %d, timed out %v, stdout %q; want %d, %v", got.Code, got.TimedOut, got.Stdout, one.code, one.timedOut)
				}
				if took := time.Since(at); took > 2500*time.Millisecond {
					t.Fatalf("waited %s for the process left behind", took)
				}
			})
		}
	})
}
