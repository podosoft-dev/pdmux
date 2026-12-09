package agent

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestEarlyHeartbeat(t *testing.T) {
	t.Run("[TC-PDAUTO-004] a hook report brings the heartbeat forward, no closer than 2s, and a burst costs one", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "activity")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		h := start(t, func(options *Options) {
			options.Activity = activity.NewObserver(activity.Options{
				Snapshot: func() (activity.Table, bool) { return nil, false },
				Hooks:    &activity.HookStore{Dir: dir},
			})
		})
		// An interval long enough that every beat after the first is an early one.
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		waitUntil(t, "the first heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 1 })
		first := time.Now()

		record := func(name string) {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(`{"state":"busy"}`), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		record("n-a.json")
		waitUntil(t, "the early heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 2 })
		// The contract's number, not the constant: a test that read minEarlyGap
		// would agree with any value it was changed to.
		if gap := time.Since(first); gap < 1900*time.Millisecond {
			t.Fatalf("an early heartbeat came %v after the last one", gap)
		}

		record("n-b.json")
		record("n-c.json")
		record("n-a.json")
		waitUntil(t, "the burst's heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 3 })
		time.Sleep(minEarlyGap + 2*activityPollInterval)
		if got := countFrames[*protocol.HeartbeatFrame](h); got != 3 {
			t.Fatalf("a burst of reports sent %d heartbeats, want 1", got-2)
		}
	})
}
