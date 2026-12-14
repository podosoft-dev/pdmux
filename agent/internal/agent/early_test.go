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

func TestHeldPromptHeartbeat(t *testing.T) {
	t.Run("[TC-PDAGENT-236] a heartbeat that held a person's prompt for its row is followed within half a second, and only while it waits", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "activity")
		root := filepath.Join(t.TempDir(), "projects")
		transcript := filepath.Join(root, "-w", "s.jsonl")
		if err := os.MkdirAll(filepath.Dir(transcript), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(transcript, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		table := fakeProcTable{
			{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"},
			{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"},
		}
		store := &activity.HookStore{Dir: dir}
		observer := activity.NewObserver(activity.Options{Snapshot: table.snapshot, Hooks: store, TranscriptRoots: []string{root}})
		h := start(t, func(options *Options) { options.Activity = observer })
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		waitUntil(t, "the first heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 1 })
		time.Sleep(minEarlyGap + 2*activityPollInterval)

		// A person's prompt whose row is not written yet: the pass holds it.
		update, _ := activity.ParseHook("claude", []byte(`{"hook_event_name":"UserPromptSubmit","prompt":"ship it","prompt_id":"p1","transcript_path":"`+transcript+`"}`))
		if err := store.Apply("n-a", "claude", update, 600, time.Now().UnixMilli()); err != nil {
			t.Fatal(err)
		}
		observer.Begin().Observe(activity.Target{Key: "n-a", ShellPID: 100})
		if !rowsHeld(observer) {
			t.Fatal("the prompt is not held")
		}
		before := countFrames[*protocol.HeartbeatFrame](h)
		h.agent.noteHeartbeat()
		h.agent.finishHeartbeat()
		began := time.Now()
		waitUntil(t, "the heartbeat after a held prompt", func() bool { return countFrames[*protocol.HeartbeatFrame](h) > before })
		if took := time.Since(began); took > 1500*time.Millisecond {
			t.Fatalf("the next heartbeat came %v later; a held prompt waits for a beat at most %v", took, minEarlyGap)
		}
		// Once the prompt's wait has run out, nothing more is asked for.
		time.Sleep(time.Second)
		settled := countFrames[*protocol.HeartbeatFrame](h)
		time.Sleep(minEarlyGap)
		if got := countFrames[*protocol.HeartbeatFrame](h); got != settled {
			t.Fatalf("%d more heartbeats after the wait ran out", got-settled)
		}
	})
}

func TestHeldPromptDeadline(t *testing.T) {
	// held starts an agent whose observer holds a person's prompt that was
	// submitted age ago and whose row is not written; the first pass has run.
	held := func(t *testing.T, age time.Duration) (*harness, *activity.Observer) {
		t.Helper()
		dir := filepath.Join(t.TempDir(), "activity")
		root := filepath.Join(t.TempDir(), "projects")
		transcript := filepath.Join(root, "-w", "s.jsonl")
		if err := os.MkdirAll(filepath.Dir(transcript), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(transcript, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		table := fakeProcTable{
			{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"},
			{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"},
		}
		store := &activity.HookStore{Dir: dir}
		observer := activity.NewObserver(activity.Options{Snapshot: table.snapshot, Hooks: store, TranscriptRoots: []string{root}})
		h := start(t, func(options *Options) { options.Activity = observer })
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		waitUntil(t, "the first heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 1 })
		// The record is written first, dated for when the beat that its change
		// asks for has gone by: that beat is not what these tests count.
		settle := minEarlyGap + 3*activityPollInterval
		update, _ := activity.ParseHook("claude", []byte(`{"hook_event_name":"UserPromptSubmit","prompt":"ship it","prompt_id":"p1","transcript_path":"`+transcript+`"}`))
		if err := store.Apply("n-a", "claude", update, 600, time.Now().Add(settle-age).UnixMilli()); err != nil {
			t.Fatal(err)
		}
		time.Sleep(settle)
		h.agent.noteHeartbeat()
		observer.Begin().Observe(activity.Target{Key: "n-a", ShellPID: 100})
		if !rowsHeld(observer) {
			t.Fatal("the prompt is not held")
		}
		return h, observer
	}
	// finish ends the beat and says how long after it the next one came.
	finish := func(t *testing.T, h *harness) time.Duration {
		t.Helper()
		before := countFrames[*protocol.HeartbeatFrame](h)
		ended := time.Now()
		h.agent.finishHeartbeat()
		waitUntil(t, "the next heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) > before })
		return time.Since(ended)
	}

	t.Run("[TC-PDAGENT-275] a beat that ends 950 ms after the prompt is followed by one no later than its wait ends", func(t *testing.T) {
		h, _ := held(t, 950*time.Millisecond)
		// The wait ends 50 ms after this beat; a 400 ms recheck would come 350 ms late.
		if took := finish(t, h); took > 250*time.Millisecond {
			t.Fatalf("the next heartbeat came %v later; the prompt's wait ended 50ms after the beat", took)
		}
	})

	t.Run("[TC-PDAGENT-276] a beat that began before the wait ended and ended after it is followed at once, and so is a beat asked for meanwhile", func(t *testing.T) {
		h, _ := held(t, 900*time.Millisecond)
		time.Sleep(150 * time.Millisecond) // the beat ends at +1050 ms, past the wait
		if took := finish(t, h); took > 250*time.Millisecond {
			t.Fatalf("the next heartbeat came %v later; the wait had already ended", took)
		}
		// Once that beat has run, a prompt nobody sees asks for nothing more.
		time.Sleep(200 * time.Millisecond)
		settled := countFrames[*protocol.HeartbeatFrame](h)
		time.Sleep(minEarlyGap)
		if got := countFrames[*protocol.HeartbeatFrame](h); got != settled {
			t.Fatalf("%d more heartbeats for a terminal no beat sees", got-settled)
		}

		h2, _ := held(t, 100*time.Millisecond)
		// A hook record changed while the beat ran: that asks for one 2 s later.
		h2.agent.early.mu.Lock()
		h2.agent.early.pending = true
		h2.agent.early.mu.Unlock()
		if took := finish(t, h2); took > 650*time.Millisecond {
			t.Fatalf("with a request made during the beat, the recheck came %v later, not 400ms", took)
		}
	})
}

// fakeProcTable is a process table of fixed processes.
type fakeProcTable []activity.Proc

func (f fakeProcTable) Proc(pid int) (activity.Proc, bool) {
	for _, proc := range f {
		if proc.PID == pid {
			return proc, true
		}
	}
	return activity.Proc{}, false
}

func (f fakeProcTable) Members(pgid int) []activity.Proc {
	var members []activity.Proc
	for _, proc := range f {
		if proc.PGID == pgid {
			members = append(members, proc)
		}
	}
	return members
}

func (fakeProcTable) Argv(int) []string { return nil }

func (f fakeProcTable) snapshot() (activity.Table, bool) { return f, true }

// rowsHeld is whether a prompt is held for its row.
func rowsHeld(o *activity.Observer) bool {
	_, held := o.RowsDue(time.Time{})
	return held
}
