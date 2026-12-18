package activity

import (
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// Codex 0.178.0's screens, as a pane showed them in a turn and after it
// (measured 2026-12-17, docs/AUTOMATION.md §2.2).
var (
	codexBusy = Screen{Lines: []string{"• Working (18s • esc to interrupt)", "", "› Ask Codex to do anything", "", "  lab-model default · ~/w/p2", "  ← for agents · ? for shortcuts"}}
	codexIdle = Screen{Lines: []string{"  Worked for <1s • 12:49", "", "› Ask Codex to do anything", "", "  lab-model default · ~/w/p1", "  ← for agents · ? for shortcuts"}}
)

func TestUnheardHooks(t *testing.T) {
	table := fakeTable{procs: []Proc{
		{PID: 100, PPID: 1, PGID: 100, TPGID: 200, Comm: "bash"},
		{PID: 200, PPID: 100, PGID: 200, TPGID: 200, Comm: "codex"},
		{PID: 101, PPID: 1, PGID: 101, TPGID: 300, Comm: "bash"},
		{PID: 300, PPID: 101, PGID: 300, TPGID: 300, Comm: "codex"},
	}}
	type fixture struct {
		observer *Observer
		store    *HookStore
		clock    *time.Time
	}
	setup := func(t *testing.T) fixture {
		t.Helper()
		clock := time.Unix(1_797_000_000, 0)
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		return fixture{observer: observerAt(t, table, &clock, store), store: store, clock: &clock}
	}
	// look is one pass over the terminal key whose shell is shell, showing screen.
	look := func(t *testing.T, f fixture, key string, shell int, screen Screen) string {
		t.Helper()
		*f.clock = f.clock.Add(time.Second)
		pass := f.observer.Begin()
		defer pass.End()
		got := pass.Observe(Target{Key: key, ShellPID: shell, Screen: func() (Screen, bool) { return screen, true }})
		if got == nil {
			t.Fatal("no activity")
		}
		return got.State
	}
	// turn is a turn the screen shows; hook, when set, is written while it runs.
	turn := func(t *testing.T, f fixture, key string, shell int, hook *HookRecord) {
		t.Helper()
		if state := look(t, f, key, shell, codexBusy); state != StateBusy {
			t.Fatalf("busy screen read as %s", state)
		}
		if hook != nil {
			record := *hook
			record.At = f.clock.UnixMilli()
			if err := f.store.Write(key, record); err != nil {
				t.Fatal(err)
			}
		}
		if state := look(t, f, key, shell, codexIdle); state != StateIdle {
			t.Fatalf("idle screen read as %s", state)
		}
	}
	unheard := func(f fixture) []string { return f.observer.Unheard() }
	// shared is a hook of the CLI that ran from its shared process in no terminal.
	shared := func(t *testing.T, f fixture) {
		t.Helper()
		f.store.MarkDetached("codex", *f.clock)
		if f.store.DetachedAt("codex") == 0 {
			t.Fatal("the mark was not written")
		}
	}
	own := &HookRecord{Adapter: "codex", State: StateIdle, Event: "Stop", PID: 200}
	// What Codex's shared daemon writes under the key it inherited: its own process.
	daemon := &HookRecord{Adapter: "codex", State: StateIdle, Event: "Stop", PID: 999}

	t.Run("[TC-PDAGENT-498] two turns on screen with no hook of the terminal make the CLI unheard, one does not", func(t *testing.T) {
		f := setup(t)
		shared(t, f)
		look(t, f, "n-a", 100, codexIdle)
		turn(t, f, "n-a", 100, nil)
		if got := unheard(f); len(got) != 0 {
			t.Fatalf("after one turn: %v", got)
		}
		turn(t, f, "n-a", 100, daemon)
		if got := unheard(f); !slices.Equal(got, []string{"codex"}) {
			t.Fatalf("after two turns: %v", got)
		}
	})

	t.Run("[TC-PDAGENT-498] turns whose hooks arrive are not unheard", func(t *testing.T) {
		f := setup(t)
		look(t, f, "n-a", 100, codexIdle)
		for range 4 {
			turn(t, f, "n-a", 100, own)
		}
		if got := unheard(f); len(got) != 0 {
			t.Fatalf("heard turns: %v", got)
		}
	})

	t.Run("[TC-PDAGENT-500] a hook of the CLI that reaches any terminal takes it off again", func(t *testing.T) {
		f := setup(t)
		shared(t, f)
		look(t, f, "n-a", 100, codexIdle)
		look(t, f, "n-b", 101, codexIdle)
		turn(t, f, "n-a", 100, nil)
		turn(t, f, "n-a", 100, nil)
		if got := unheard(f); !slices.Equal(got, []string{"codex"}) {
			t.Fatalf("not unheard: %v", got)
		}
		turn(t, f, "n-b", 101, &HookRecord{Adapter: "codex", State: StateIdle, Event: "Stop", PID: 300})
		if got := unheard(f); len(got) != 0 {
			t.Fatalf("still unheard after a hook reached n-b: %v", got)
		}
		// The streak in n-a began before that hook: it starts again.
		turn(t, f, "n-a", 100, nil)
		if got := unheard(f); len(got) != 0 {
			t.Fatalf("unheard again after one more turn: %v", got)
		}
		turn(t, f, "n-a", 100, nil)
		if got := unheard(f); len(got) != 0 {
			t.Fatalf("unheard again within %v of the hook that reached n-b: %v", unheardQuiet, got)
		}
		// No hook reached a terminal for unheardQuiet: the next unheard turn counts.
		*f.clock = f.clock.Add(unheardQuiet)
		shared(t, f)
		turn(t, f, "n-a", 100, nil)
		if got := unheard(f); !slices.Equal(got, []string{"codex"}) {
			t.Fatalf("not unheard after %v without a heard hook: %v", unheardQuiet, got)
		}
	})

	t.Run("[TC-PDAGENT-513] unheard turns in one terminal do not make the CLI unheard while no hook of it ran from a process in no terminal", func(t *testing.T) {
		// A session opened before the hooks were installed never runs them; another
		// terminal's session does.
		f := setup(t)
		look(t, f, "n-a", 100, codexIdle)
		look(t, f, "n-b", 101, codexIdle)
		for round := range 6 {
			turn(t, f, "n-a", 100, nil)
			turn(t, f, "n-a", 100, nil)
			if got := unheard(f); len(got) != 0 {
				t.Fatalf("round %d: unheard from one stale terminal: %v", round, got)
			}
			if round%2 == 0 {
				turn(t, f, "n-b", 101, &HookRecord{Adapter: "codex", State: StateIdle, Event: "Stop", PID: 300})
			}
			*f.clock = f.clock.Add(unheardQuiet)
		}
	})

	t.Run("[TC-PDAGENT-513] the shared process's hooks make it unheard, and only while that was within a day", func(t *testing.T) {
		f := setup(t)
		shared(t, f)
		look(t, f, "n-a", 100, codexIdle)
		turn(t, f, "n-a", 100, nil)
		turn(t, f, "n-a", 100, nil)
		if got := unheard(f); !slices.Equal(got, []string{"codex"}) {
			t.Fatalf("the shared-process case is not unheard: %v", got)
		}

		old := setup(t)
		old.store.MarkDetached("codex", old.clock.Add(-detachedWindow-time.Minute))
		look(t, old, "n-a", 100, codexIdle)
		for range 3 {
			turn(t, old, "n-a", 100, nil)
		}
		if got := unheard(old); len(got) != 0 {
			t.Fatalf("unheard on a mark older than %v: %v", detachedWindow, got)
		}
	})

	t.Run("[TC-PDAGENT-513] a heard terminal and an unheard one do not turn the state over and over", func(t *testing.T) {
		f := setup(t)
		look(t, f, "n-a", 100, codexIdle)
		look(t, f, "n-b", 101, codexIdle)
		var states []bool
		for range 8 {
			shared(t, f)
			turn(t, f, "n-a", 100, nil)
			turn(t, f, "n-a", 100, nil)
			states = append(states, len(unheard(f)) != 0)
			turn(t, f, "n-b", 101, &HookRecord{Adapter: "codex", State: StateIdle, Event: "Stop", PID: 300})
			states = append(states, len(unheard(f)) != 0)
			*f.clock = f.clock.Add(30 * time.Second)
		}
		flips := 0
		for i := 1; i < len(states); i++ {
			if states[i] != states[i-1] {
				flips++
			}
		}
		// Unheard once (no hook had reached a terminal yet), heard once, and then stays.
		if !states[0] || flips != 1 {
			t.Fatalf("states %v: %d flips", states, flips)
		}
	})
}
