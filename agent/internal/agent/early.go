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
	mu    sync.Mutex
	last  time.Time
	timer *time.Timer
	// due is when the scheduled timer fires; gen tells a timer that was moved
	// from the one that replaced it.
	due     time.Time
	gen     int
	pending bool
	closed  bool
}

// rowRecheck is how soon a heartbeat follows one that held a person's prompt for
// its transcript row (activity.Observer.RowsDue): the row is written 68 to
// 292 ms after the hook (Claude Code 2.1.346), and a prompt waits at most a
// second for it, so this costs at most three heartbeats per prompt. The beat
// comes no later than the end of the prompt's wait, and at once when that has
// passed during the beat.
const rowRecheck = 400 * time.Millisecond

// requestHeartbeat asks for a heartbeat as soon as minEarlyGap allows. Requests
// made while one is scheduled are the same request.
func (a *Agent) requestHeartbeat() {
	a.requestHeartbeatAfter(minEarlyGap)
}

// requestHeartbeatAfter asks for a heartbeat gap after the last one began.
func (a *Agent) requestHeartbeatAfter(gap time.Duration) {
	a.early.mu.Lock()
	last := a.early.last
	a.early.mu.Unlock()
	a.requestHeartbeatBy(last.Add(gap))
}

// requestHeartbeatBy asks for a heartbeat at due, at once when that has passed.
// A heartbeat already scheduled no later is the same request; one scheduled
// later is moved to due, so a request never makes another wait longer.
func (a *Agent) requestHeartbeatBy(due time.Time) {
	a.early.mu.Lock()
	defer a.early.mu.Unlock()
	if a.early.closed || a.early.timer != nil && !a.early.due.After(due) {
		return
	}
	if a.early.timer != nil {
		a.early.timer.Stop()
	}
	a.early.gen++
	gen := a.early.gen
	a.early.due = due
	a.early.timer = time.AfterFunc(max(time.Until(due), 0), func() {
		a.early.mu.Lock()
		if a.early.gen != gen {
			// Moved: the timer that replaced this one sends the heartbeat.
			a.early.mu.Unlock()
			return
		}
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
	last := a.early.last
	a.early.mu.Unlock()
	if pending {
		a.requestHeartbeat()
	}
	if a.activity == nil {
		return
	}
	if due, held := a.activity.RowsDue(last); held {
		// A person's prompt held for its row: report it as soon as the row
		// says, and no later than its wait ends.
		next := last.Add(rowRecheck)
		if due.Before(next) {
			next = due
		}
		a.requestHeartbeatBy(next)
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
				if a.dispatched.any(time.Now()) {
					// A question may have opened in a session a run holds: look
					// now, so an answer typed at once is judged as one (answer.go).
					a.lookSoon()
				}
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
