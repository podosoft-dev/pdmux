package agent

import (
	"context"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

// minEarlyGap is the closest an early heartbeat comes to the one before it:
// several hooks firing in a burst (a tool call is two events) cost one frame.
const minEarlyGap = 2 * time.Second

// activityPollInterval is how often the hook directory is looked at. A look is
// one directory read, with no process or screen work.
const activityPollInterval = time.Second

// earlyBeats sends a heartbeat soon after a session's activity changes, rather
// than up to one interval later — a person waiting on "is it asking me
// something" should not wait out five seconds of a timer.
//
// The signal is a hook writing its record: that is the moment the CLI says its
// state moved. A change only the screen shows still waits for the regular beat;
// detecting it would mean judging every session every second.
type earlyBeats struct {
	mu      sync.Mutex
	last    time.Time
	timer   *time.Timer
	pending bool
	closed  bool
}

// requestHeartbeat asks for a heartbeat as soon as minEarlyGap allows. Requests
// made while one is scheduled are the same request.
func (a *Agent) requestHeartbeat() {
	a.early.mu.Lock()
	defer a.early.mu.Unlock()
	if a.early.closed || a.early.timer != nil {
		return
	}
	wait := max(minEarlyGap-time.Since(a.early.last), 0)
	a.early.timer = time.AfterFunc(wait, func() {
		a.early.mu.Lock()
		a.early.timer = nil
		closed := a.early.closed
		a.early.mu.Unlock()
		if !closed {
			a.spawnPass("heartbeat", a.earlyHeartbeatPass)
		}
	})
}

// earlyHeartbeatPass runs the heartbeat, or, when one is already being built,
// asks for another after it: the running one may have read the processes before
// the change it was asked for.
func (a *Agent) earlyHeartbeatPass(ctx context.Context) {
	if a.runHeartbeat(ctx) {
		return
	}
	a.early.mu.Lock()
	a.early.pending = true
	a.early.mu.Unlock()
}

// noteHeartbeat records a heartbeat's start; finishHeartbeat sends the one a
// request made while it ran is owed.
func (a *Agent) noteHeartbeat() {
	a.early.mu.Lock()
	a.early.last = time.Now()
	a.early.mu.Unlock()
}

func (a *Agent) finishHeartbeat() {
	a.early.mu.Lock()
	pending := a.early.pending
	a.early.pending = false
	a.early.mu.Unlock()
	if pending {
		a.requestHeartbeat()
	}
}

// stopEarlyBeats ends early heartbeats before the passes drain on shutdown.
func (a *Agent) stopEarlyBeats() {
	a.early.mu.Lock()
	defer a.early.mu.Unlock()
	a.early.closed = true
	if a.early.timer != nil {
		a.early.timer.Stop()
		a.early.timer = nil
	}
}

// watchActivity asks for an early heartbeat whenever a hook record changes.
func (a *Agent) watchActivity(ctx context.Context, dir string) {
	defer a.stopEarlyBeats()
	if dir == "" {
		<-ctx.Done()
		return
	}
	ticker := time.NewTicker(activityPollInterval)
	defer ticker.Stop()
	seen := hookSignature(dir)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if signature := hookSignature(dir); signature != seen {
				seen = signature
				a.requestHeartbeat()
			}
		}
	}
}

// hookSignature names every record and when it was written. An unreadable
// directory is a signature too: it changes when the directory appears.
func hookSignature(dir string) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	parts := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		parts = append(parts, entry.Name()+"@"+info.ModTime().Format(time.RFC3339Nano))
	}
	sort.Strings(parts)
	return strings.Join(parts, "|")
}
