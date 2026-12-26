package activity

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// fakeTable is a process table a test writes by hand.
type fakeTable struct {
	procs []Proc
	argv  map[int][]string
}

func (f fakeTable) snapshot() (Table, bool) {
	return newSnapshot(f.procs, func(pid int) []string { return f.argv[pid] }), true
}

func observerAt(t *testing.T, table fakeTable, now *time.Time, hooks *HookStore) *Observer {
	t.Helper()
	return NewObserver(Options{Snapshot: table.snapshot, Hooks: hooks, Now: func() time.Time { return *now }})
}

func TestForegroundProcess(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 100, Comm: "bash"}

	t.Run("[TC-PDAUTO-002] a shell that owns its terminal is a free prompt", func(t *testing.T) {
		got := observerAt(t, fakeTable{procs: []Proc{shell}}, &now, nil).Begin().Observe(Target{Key: "n-a", ShellPID: 100})
		if got == nil || got.State != StateShell || got.Source != SourceProcess || got.Program != nil {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("[TC-PDAUTO-002] another program in the foreground is named, not called free", func(t *testing.T) {
		vim := Proc{PID: 200, PPID: 100, PGID: 200, TPGID: 200, Comm: "vim"}
		busyShell := shell
		busyShell.TPGID = 200
		got := observerAt(t, fakeTable{procs: []Proc{busyShell, vim}}, &now, nil).Begin().Observe(Target{Key: "n-a", ShellPID: 100})
		if got == nil || got.State != StateProgram || got.Program == nil || *got.Program != "vim" {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("[TC-PDAUTO-002] an npm CLI is found by its script name or its native child", func(t *testing.T) {
		node := Proc{PID: 300, PPID: 100, PGID: 300, TPGID: 300, Comm: "node"}
		busyShell := shell
		busyShell.TPGID = 300
		for _, table := range []fakeTable{
			{procs: []Proc{busyShell, node}, argv: map[int][]string{300: {"node", "/usr/lib/node_modules/@openai/codex/bin/codex.js"}}},
			{procs: []Proc{busyShell, node, {PID: 301, PPID: 300, PGID: 300, Comm: "codex"}}, argv: map[int][]string{300: {"node", "/opt/x/run.js"}}},
		} {
			got := observerAt(t, table, &now, nil).Begin().Observe(Target{Key: "n-a", ShellPID: 100})
			if got == nil || got.Profile == nil || *got.Profile != "codex" || got.State != StateUnknown {
				t.Fatalf("got %+v", got)
			}
		}
	})

	t.Run("[TC-PDAUTO-002] a pane started straight into an AI CLI is that CLI, not a shell", func(t *testing.T) {
		claude := Proc{PID: 400, PPID: 1, PGID: 400, TPGID: 400, Comm: "claude"}
		screen := Screen{Lines: []string{"x", "  ⏵⏵ bypass permissions on · esc to interrupt"}}
		got := observerAt(t, fakeTable{procs: []Proc{claude}}, &now, nil).Begin().Observe(Target{
			Key: "t-a-1", ShellPID: 400, Screen: func() (Screen, bool) { return screen, true },
		})
		if got == nil || got.State != StateBusy || got.Source != SourceScreen || *got.Profile != "claude" {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("[TC-PDAUTO-002] a terminal whose process is gone says nothing", func(t *testing.T) {
		got := observerAt(t, fakeTable{procs: []Proc{shell}}, &now, nil).Begin().Observe(Target{Key: "n-a", ShellPID: 999})
		if got != nil {
			t.Fatalf("got %+v", got)
		}
		unreadable := NewObserver(Options{Snapshot: func() (Table, bool) { return nil, false }})
		if got := unreadable.Begin().Observe(Target{Key: "n-a", ShellPID: 100}); got != nil {
			t.Fatalf("an unreadable table judged %+v", got)
		}
	})

	t.Run("[TC-PDAUTO-002] the engine's foreground group is used before the table's", func(t *testing.T) {
		sleep := Proc{PID: 500, PPID: 100, PGID: 500, Comm: "sleep"}
		got := observerAt(t, fakeTable{procs: []Proc{shell, sleep}}, &now, nil).Begin().Observe(Target{Key: "n-a", ShellPID: 100, ForegroundPgid: 500})
		if got == nil || got.State != StateProgram || *got.Program != "sleep" {
			t.Fatalf("got %+v", got)
		}
	})
}

func TestHookAndScreen(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}
	claude := Proc{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}
	table := fakeTable{procs: []Proc{shell, claude}}
	store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
	idle := Screen{Lines: []string{"  Opus 5.5 with high effort · Max", "❯ "}, CursorX: 2, CursorY: 1}
	unknown := Screen{Lines: []string{"compacting the conversation"}}

	t.Run("[TC-PDAUTO-009] the screen wins over a hook that missed an event, and the hook fills a screen it cannot read", func(t *testing.T) {
		if err := store.Write("n-s", HookRecord{Adapter: "claude", State: StateBusy, PID: 600, Model: "opus", Effort: "max"}); err != nil {
			t.Fatal(err)
		}
		clock := now
		observer := observerAt(t, table, &clock, store)
		got := observer.Begin().Observe(Target{Key: "n-s", ShellPID: 100, Screen: func() (Screen, bool) { return idle, true }})
		// [TC-PDAUTO-040] An idle-looking screen under a busy hook leaves the hook's
		// state standing, however long it lasts.
		if got.State != StateBusy || got.Source != SourceHook || got.Ended != nil {
			t.Fatalf("an idle screen under a busy hook: %+v", got)
		}
		clock = clock.Add(10 * time.Minute)
		got = observer.Begin().Observe(Target{Key: "n-s", ShellPID: 100, Screen: func() (Screen, bool) { return idle, true }})
		if got.State != StateBusy || got.Source != SourceHook || got.Ended != nil {
			t.Fatalf("ten minutes on: %+v", got)
		}
		// The CLI's interrupt notice last above the input is the evidence.
		interrupted := Screen{Lines: []string{"  Opus 5.5 with high effort · Max", "  ⎿  Interrupted · What should Claude do instead?", "", "────", "❯ "}, CursorX: 2, CursorY: 4}
		got = observer.Begin().Observe(Target{Key: "n-s", ShellPID: 100, Screen: func() (Screen, bool) { return interrupted, true }})
		if got.State != StateIdle || got.Source != SourceScreen || *got.Model != "Opus 5.5" || *got.Effort != "high" {
			t.Fatalf("screen verdict: %+v", got)
		}
		if got.Ended == nil || *got.Ended != EndedInterrupt {
			t.Fatalf("the notice did not end the turn as an interrupt: %+v", got.Ended)
		}
		got = observer.Begin().Observe(Target{Key: "n-s", ShellPID: 100, Screen: func() (Screen, bool) { return unknown, true }})
		if got.State != StateBusy || got.Source != SourceHook {
			t.Fatalf("hook verdict: %+v", got)
		}
		// A record from an earlier run of the CLI is not this run's.
		if err := store.Write("n-s", HookRecord{Adapter: "claude", State: StateWaiting, PID: 599}); err != nil {
			t.Fatal(err)
		}
		got = observer.Begin().Observe(Target{Key: "n-s", ShellPID: 100, Screen: func() (Screen, bool) { return unknown, true }})
		if got.State != StateUnknown {
			t.Fatalf("a stale record decided: %+v", got)
		}
	})

	t.Run("[TC-PDAUTO-033] how a turn ended: the hook's word or the agent's own interrupt", func(t *testing.T) {
		clock := now
		observer := observerAt(t, table, &clock, store)
		target := Target{Key: "n-e", ShellPID: 100, Screen: func() (Screen, bool) { return idle, true }}
		write := func(record HookRecord) {
			t.Helper()
			record.PID = 600
			if err := store.Write("n-e", record); err != nil {
				t.Fatal(err)
			}
		}
		ended := func(got *string) string {
			if got == nil {
				return ""
			}
			return *got
		}
		// A Stop that lands after the screen turned idle ends it as a stop.
		write(HookRecord{Adapter: "claude", State: StateBusy, Event: "PreToolUse", At: clock.UnixMilli()})
		if got := observer.Begin().Observe(target); got.State != StateBusy || got.Source != SourceHook {
			t.Fatalf("before the Stop: %+v", got)
		}
		clock = clock.Add(5 * time.Second)
		write(HookRecord{Adapter: "claude", State: StateIdle, Event: "Stop", Ended: EndedStop, At: clock.UnixMilli()})
		if got := observer.Begin().Observe(target); got.State != StateIdle || got.Source != SourceScreen || ended(got.Ended) != EndedStop {
			t.Fatalf("a late Stop: %+v %q", got, ended(got.Ended))
		}
		// A failure, and a session that only started, say so or nothing.
		write(HookRecord{Adapter: "claude", State: StateIdle, Event: "StopFailure", Ended: EndedFailure, At: clock.UnixMilli()})
		if got := observer.Begin().Observe(target); ended(got.Ended) != EndedFailure {
			t.Fatalf("failure: %q", ended(got.Ended))
		}
		write(HookRecord{Adapter: "claude", State: StateIdle, Event: "SessionStart", At: clock.UnixMilli()})
		if got := observer.Begin().Observe(target); got.Ended != nil {
			t.Fatalf("no turn ran: %q", ended(got.Ended))
		}
		// Busy again: the ending is forgotten.
		busyScreen := Screen{Lines: []string{"esc to interrupt"}}
		write(HookRecord{Adapter: "claude", State: StateBusy, Event: "UserPromptSubmit", At: clock.UnixMilli()})
		if got := observer.Begin().Observe(Target{Key: "n-e", ShellPID: 100, Screen: func() (Screen, bool) { return busyScreen, true }}); got.State != StateBusy || got.Ended != nil {
			t.Fatalf("busy: %+v", got)
		}
		// The agent pressed the interrupt key itself: an idle screen is the end.
		clock = clock.Add(time.Second)
		observer.NoteInterrupt("n-e")
		if got := observer.Begin().Observe(target); got.State != StateIdle || ended(got.Ended) != EndedInterrupt {
			t.Fatalf("own interrupt: %+v %q", got, ended(got.Ended))
		}
		// An answer's keys that ended the turn with no hook (a rejected plan): the
		// hook still says waiting, and the idle screen after the keys is an ended
		// turn at once, not the plan still asked.
		clock = clock.Add(time.Second)
		write(HookRecord{Adapter: "claude", State: StateWaiting, Event: "PermissionRequest", At: clock.UnixMilli(), Ask: &protocol.MuxAsk{Kind: "plan", Text: "Create hello.txt", Questions: []protocol.MuxAskQuestion{}}})
		clock = clock.Add(time.Second)
		observer.NoteKeys("n-e")
		if got := observer.Begin().Observe(target); got.State != StateIdle || ended(got.Ended) != EndedInterrupt || got.Ask != nil {
			t.Fatalf("keys that ended the turn: %+v %q", got, ended(got.Ended))
		}
		// Keys pressed before the hook last spoke say nothing of what it says now.
		clock = clock.Add(time.Second)
		write(HookRecord{Adapter: "claude", State: StateWaiting, Event: "PermissionRequest", At: clock.UnixMilli(), Ask: &protocol.MuxAsk{Kind: "plan", Text: "Use echo", Questions: []protocol.MuxAskQuestion{}}})
		if got := observer.Begin().Observe(target); got.State != StateWaiting || got.Source != SourceHook {
			t.Fatalf("keys before the hook's report: %+v", got)
		}
		// A CLI whose hooks do not report every turn's end: the screen decides.
		write(HookRecord{Adapter: "opencode", State: StateBusy, Event: "session.status", At: clock.UnixMilli()})
		other := observerAt(t, table, &clock, store)
		if got := other.Begin().Observe(target); got.State != StateIdle || got.Source != SourceScreen || got.Ended != nil {
			t.Fatalf("opencode: %+v", got)
		}
	})

	t.Run("[TC-PDAUTO-032] what is asked shows only while waiting, from the foreground CLI's record", func(t *testing.T) {
		clock := now
		observer := observerAt(t, table, &clock, store)
		waiting := Screen{Lines: []string{"Do you want to proceed?", "Esc to cancel"}}
		target := Target{Key: "n-q", ShellPID: 100, Screen: func() (Screen, bool) { return waiting, true }}
		ask := protocol.NewMuxAsk()
		ask.Kind, ask.Text = AskPermission, "make test"
		if err := store.Write("n-q", HookRecord{Adapter: "claude", State: StateWaiting, PID: 600, Ask: &ask, At: clock.UnixMilli()}); err != nil {
			t.Fatal(err)
		}
		if got := observer.Begin().Observe(target); got.State != StateWaiting || got.Ask == nil || got.Ask.Text != "make test" {
			t.Fatalf("waiting: %+v", got)
		}
		busyScreen := Screen{Lines: []string{"esc to interrupt"}}
		if got := observer.Begin().Observe(Target{Key: "n-q", ShellPID: 100, Screen: func() (Screen, bool) { return busyScreen, true }}); got.Ask != nil {
			t.Fatalf("an ask while busy: %+v", got.Ask)
		}
		if err := store.Write("n-q", HookRecord{Adapter: "claude", State: StateWaiting, PID: 599, Ask: &ask}); err != nil {
			t.Fatal(err)
		}
		if got := observer.Begin().Observe(target); got.Ask != nil {
			t.Fatalf("another run's ask: %+v", got.Ask)
		}
	})

	t.Run("[TC-PDAUTO-034] a prompt the hooks report is a person's unless the agent submitted it", func(t *testing.T) {
		clock := now
		observer := observerAt(t, table, &clock, store)
		target := Target{Key: "n-p", ShellPID: 100, Screen: func() (Screen, bool) { return unknown, true }}
		prompt := func(at time.Time) {
			t.Helper()
			if err := store.Write("n-p", HookRecord{Adapter: "claude", State: StateBusy, PID: 600, PromptAt: at.UnixMilli(), At: at.UnixMilli()}); err != nil {
				t.Fatal(err)
			}
		}
		// Older than the agent: not news.
		prompt(now.Add(-time.Minute))
		if got := observer.Begin().Observe(target); got.HumanInputAt != nil {
			t.Fatalf("a prompt from before the agent: %d", *got.HumanInputAt)
		}
		// The agent's own, within its window and the margin.
		clock = clock.Add(10 * time.Second)
		done := observer.OwnPrompt("n-p")
		clock = clock.Add(2 * time.Second)
		done()
		prompt(clock.Add(time.Second))
		if got := observer.Begin().Observe(target); got.HumanInputAt != nil {
			t.Fatalf("the agent's own prompt read as a person's: %d", *got.HumanInputAt)
		}
		// A person's, well after it.
		clock = clock.Add(30 * time.Second)
		prompt(clock)
		if got := observer.Begin().Observe(target); got.HumanInputAt == nil || *got.HumanInputAt != clock.Unix() {
			t.Fatalf("a person's prompt: %+v", got.HumanInputAt)
		}
		// The engine's own count still works, and the later of the two wins.
		later := clock.Add(5 * time.Second)
		target.HumanInputAt = later.UnixMilli()
		if got := observer.Begin().Observe(target); *got.HumanInputAt != later.Unix() {
			t.Fatalf("the engine's later typing: %d", *got.HumanInputAt)
		}
	})

	t.Run("[TC-PDAUTO-001] since holds while the state holds, and a screen read stands while nothing moved", func(t *testing.T) {
		clock := now
		observer := observerAt(t, table, &clock, nil)
		reads := 0
		target := Target{Key: "n-r", ShellPID: 100, Revision: "1", Screen: func() (Screen, bool) { reads++; return idle, true }}
		first := observer.Begin().Observe(target)
		clock = clock.Add(10 * time.Second)
		second := observer.Begin().Observe(target)
		if reads != 1 || *first.Since != *second.Since || *second.Model != "Opus 5.5" {
			t.Fatalf("reads %d, since %d -> %d, %+v", reads, *first.Since, *second.Since, second)
		}
		target.Revision = "2"
		busy := Screen{Lines: []string{"esc to interrupt"}}
		target.Screen = func() (Screen, bool) { reads++; return busy, true }
		clock = clock.Add(5 * time.Second)
		third := observer.Begin().Observe(target)
		if reads != 2 || third.State != StateBusy || *third.Since != clock.Unix() || *third.Model != "Opus 5.5" {
			t.Fatalf("after a change: reads %d %+v", reads, third)
		}
	})

	t.Run("[TC-PDAUTO-001] a screen read in the second of the last change is read again, and so is one older than the CLI's report", func(t *testing.T) {
		clock := now
		observer := observerAt(t, table, &clock, store)
		_ = store.Remove("n-w")
		reads := 0
		current := Screen{Lines: []string{"esc to interrupt"}}
		target := Target{Key: "n-w", ShellPID: 100, Revision: "1784000000", RevisionSecond: clock.Unix(),
			Screen: func() (Screen, bool) { reads++; return current, true }}
		if got := observer.Begin().Observe(target); got.State != StateBusy {
			t.Fatalf("first read: %+v", got)
		}
		// The dialog paints within the same second: tmux's activity second is
		// unchanged, so the revision is too.
		current = Screen{Lines: []string{"Do you want to proceed?", "Esc to cancel"}}
		clock = clock.Add(400 * time.Millisecond)
		if got := observer.Begin().Observe(target); got.State != StateWaiting || reads != 2 {
			t.Fatalf("same-second change: reads %d %+v", reads, got)
		}
		// That read was still inside the second, so the next one reads again; a
		// read after the second ended stands.
		clock = clock.Add(2 * time.Second)
		observer.Begin().Observe(target)
		clock = clock.Add(2 * time.Second)
		observer.Begin().Observe(target)
		if reads != 3 {
			t.Fatalf("a settled screen was read %d times, want 3", reads)
		}
		// The CLI reports after that read: the screen is looked at again.
		current = Screen{Lines: []string{"esc to interrupt"}}
		if err := store.Write("n-w", HookRecord{Adapter: "claude", State: StateBusy, PID: 600, At: clock.Add(time.Second).UnixMilli()}); err != nil {
			t.Fatal(err)
		}
		clock = clock.Add(2 * time.Second)
		if got := observer.Begin().Observe(target); got.State != StateBusy || reads != 4 {
			t.Fatalf("after a newer report: reads %d %+v", reads, got)
		}
	})
}

// TestRecordedTurnEnds plays screens recorded from Claude Code 2.1.346 at 50
// columns against the hook record each was recorded under.
func TestRecordedTurnEnds(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "bash"}
	claude := Proc{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}
	table := fakeTable{procs: []Proc{shell, claude}}
	store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
	ended := func(got *string) string {
		if got == nil {
			return ""
		}
		return *got
	}

	t.Run("[TC-PDAUTO-040] a working turn whose screen looks idle stays busy while the hook says so", func(t *testing.T) {
		builtin := profileNamed(t, "claude")
		// The same profile without the rules for a cut hint and the spinner row: what an
		// agent from before them, or a server's claude profile without them, reads.
		var older Profile = builtin
		older.Rules = nil
		for _, rule := range builtin.Rules {
			if rule.State != StateBusy || rule.Pattern.String() == `\besc to interrupt\b` {
				older.Rules = append(older.Rules, rule)
			}
		}
		cases := []struct {
			name    string
			profile Profile
		}{
			// Captured while the answer streamed and the rows under the input were being
			// redrawn: it looks idle with every rule there is.
			{"cl80-busy-redraw", builtin},
			{"cl50-busy-stream-shell", older},
			{"cl50-busy-tool-shells", older},
			{"cl50-busy-below-notice", older},
		}
		for i, c := range cases {
			screen, key := loadScreen(t, c.name), fmt.Sprintf("n-b%d", i)
			// The frame must still look idle for this to test anything.
			if got := ReadScreen(c.profile, screen); got.State != StateIdle {
				t.Fatalf("%s now reads %q: keep a frame that looks idle while the turn works", c.name, got.State)
			}
			clock := now
			observer := NewObserver(Options{Profiles: []Profile{c.profile}, Snapshot: table.snapshot, Hooks: store, Now: func() time.Time { return clock }})
			if err := store.Write(key, HookRecord{Adapter: "claude", State: StateBusy, Event: "PreToolUse", PID: 600, At: clock.UnixMilli()}); err != nil {
				t.Fatal(err)
			}
			target := Target{Key: key, ShellPID: 100, Screen: func() (Screen, bool) { return screen, true }}
			for _, after := range []time.Duration{0, 3 * time.Second, 2 * time.Minute} {
				clock = now.Add(after)
				// The screen changes: the quiet-screen ending is a separate case.
				target.Revision = fmt.Sprint(after)
				got := observer.Begin().Observe(target)
				if got.State != StateBusy || got.Source != SourceHook || got.Ended != nil {
					t.Fatalf("%s after %v: state %s source %s ended %q, want the hook's busy", c.name, after, got.State, got.Source, ended(got.Ended))
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-043] a question the hook says is open ends once the input box stands idle for three seconds", func(t *testing.T) {
		// Escape on Claude Code 2.1.346's plan dialog at 50 columns: the box comes
		// back with no notice above it, and a hook from before the Interrupt event
		// still says waiting.
		declined := loadScreen(t, "cl50-plan-declined")
		open := loadScreen(t, "cl50-plan-open")
		// The open dialog with a prompt's echo still on screen and its last hint
		// not drawn: the idle rule matches the echo, and only the missing box says
		// the dialog is up.
		hintless := slices.DeleteFunc(slices.Clone(open.Lines[1:]), func(line string) bool {
			return strings.HasSuffix(strings.TrimRight(line, " "), "· esc to")
		})
		if len(hintless) != len(open.Lines)-2 {
			t.Fatal("the recorded dialog has no hint broken after `esc to`")
		}
		echoed := Screen{Lines: append([]string{"❯ Make a plan to create hi.txt"}, hintless...), CursorX: open.CursorX, CursorY: open.CursorY}
		if got := ReadScreen(profileNamed(t, "claude"), echoed); got.State != StateIdle {
			t.Fatalf("the echoed dialog reads %q: it has to look idle to test the box", got.State)
		}
		cases := []struct {
			name   string
			screen Screen
			hook   string
			want   map[time.Duration]string
		}{
			{"declined", declined, StateWaiting, map[time.Duration]string{0: StateWaiting, 2 * time.Second: StateWaiting, 3 * time.Second: StateIdle}},
			{"open with an echo", echoed, StateWaiting, map[time.Duration]string{0: StateWaiting, 3 * time.Second: StateWaiting, 10 * time.Minute: StateWaiting}},
			{"declined while the hook says busy", declined, StateBusy, map[time.Duration]string{0: StateBusy, 3 * time.Second: StateBusy, 30 * time.Second: StateBusy}},
		}
		for i, c := range cases {
			key := fmt.Sprintf("n-w%d", i)
			clock := now
			observer := observerAt(t, table, &clock, store)
			if err := store.Write(key, HookRecord{Adapter: "claude", State: c.hook, Event: "PermissionRequest", PID: 600, At: clock.UnixMilli()}); err != nil {
				t.Fatal(err)
			}
			target := Target{Key: key, ShellPID: 100, Screen: func() (Screen, bool) { return c.screen, true }}
			for _, after := range []time.Duration{0, 2 * time.Second, 3 * time.Second, 30 * time.Second, 10 * time.Minute} {
				want, ok := c.want[after]
				if !ok {
					continue
				}
				clock = now.Add(after)
				// The revision moves: this is not the quiet-screen ending.
				target.Revision = fmt.Sprint(after)
				got := observer.Begin().Observe(target)
				if got.State != want {
					t.Fatalf("%s after %v: state %s source %s, want %s", c.name, after, got.State, got.Source, want)
				}
				if want == StateIdle && (got.Source != SourceScreen || ended(got.Ended) != EndedInterrupt) {
					t.Fatalf("%s after %v: source %s ended %q, want the screen's interrupt", c.name, after, got.Source, ended(got.Ended))
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-046] a running turn whose idle-looking screen does not change for 90 seconds ends, marked quiet", func(t *testing.T) {
		screen := loadScreen(t, "cl50-idle-shell")
		type pass struct {
			after    time.Duration
			revision string
			want     string
		}
		cases := []struct {
			name   string
			screen Screen
			hook   time.Duration
			passes []pass
		}{
			{"unchanged", screen, 0, []pass{{0, "a", StateBusy}, {60 * time.Second, "a", StateBusy}, {85 * time.Second, "a", StateBusy}, {90 * time.Second, "a", StateIdle}}},
			{"changed at a minute", screen, 0, []pass{{0, "a", StateBusy}, {60 * time.Second, "b", StateBusy}, {120 * time.Second, "b", StateBusy}, {150 * time.Second, "b", StateIdle}}},
			{"the hook spoke late", screen, 80 * time.Second, []pass{{0, "a", StateBusy}, {90 * time.Second, "a", StateBusy}, {170 * time.Second, "a", StateIdle}}},
			{"no revision", screen, 0, []pass{{0, "", StateBusy}, {10 * time.Minute, "", StateBusy}}},
			{"the spinner row", loadScreen(t, "cl50-busy-stream-shell"), 0, []pass{{0, "a", StateBusy}, {10 * time.Minute, "a", StateBusy}}},
		}
		for i, c := range cases {
			key := fmt.Sprintf("n-q%d", i)
			clock := now
			observer := observerAt(t, table, &clock, store)
			if err := store.Write(key, HookRecord{Adapter: "claude", State: StateBusy, Event: "PreToolUse", PID: 600, At: now.Add(c.hook).UnixMilli()}); err != nil {
				t.Fatal(err)
			}
			for _, step := range c.passes {
				clock = now.Add(step.after)
				target := Target{Key: key, ShellPID: 100, Revision: step.revision, Screen: func() (Screen, bool) { return c.screen, true }}
				got := observer.Begin().Observe(target)
				if got.State != step.want {
					t.Fatalf("%s after %v: state %s source %s, want %s", c.name, step.after, got.State, got.Source, step.want)
				}
				if step.want == StateIdle && (got.Source != SourceQuiet || ended(got.Ended) != EndedInterrupt) {
					t.Fatalf("%s after %v: source %s ended %q, want quiet and interrupt", c.name, step.after, got.Source, ended(got.Ended))
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-041] the CLI's interrupt notice ends a running or waiting turn at once", func(t *testing.T) {
		cases := []struct {
			name, state, event string
		}{
			{"cl50-interrupted-tool", StateBusy, "PreToolUse"},
			{"cl50-interrupted-stream", StateBusy, "UserPromptSubmit"},
			{"cl50-interrupted-permission", StateWaiting, "PermissionRequest"},
		}
		for i, c := range cases {
			screen, key := loadScreen(t, c.name), fmt.Sprintf("n-i%d", i)
			clock := now
			observer := observerAt(t, table, &clock, store)
			ask := protocol.NewMuxAsk()
			ask.Kind, ask.Text = AskPermission, "touch probe-file.txt"
			if err := store.Write(key, HookRecord{Adapter: "claude", State: c.state, Event: c.event, PID: 600, At: clock.UnixMilli(), Ask: &ask}); err != nil {
				t.Fatal(err)
			}
			got := observer.Begin().Observe(Target{Key: key, ShellPID: 100, Screen: func() (Screen, bool) { return screen, true }})
			if got.State != StateIdle || got.Source != SourceScreen || ended(got.Ended) != EndedInterrupt || got.Ask != nil {
				t.Fatalf("%s: state %s source %s ended %q, want idle from the screen, ended interrupt", c.name, got.State, got.Source, ended(got.Ended))
			}
		}
	})
}

func TestFrontAI(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "bash"}

	t.Run("[TC-PDAGENT-340] the CLI in front is the one the terminal's shell ran, a child or a grandchild, and no other", func(t *testing.T) {
		for _, c := range []struct {
			name  string
			procs []Proc
			want  int
		}{
			{"the shell's child", []Proc{shell, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}}, 600},
			{"a wrapper's child", []Proc{shell, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "env"}, {PID: 650, PPID: 600, PGID: 600, TPGID: 600, Comm: "claude"}}, 650},
			{"a CLI the shell did not run", []Proc{shell, {PID: 600, PPID: 1, PGID: 600, TPGID: 600, Comm: "claude"}}, 0},
			{"a program that is not an AI CLI", []Proc{shell, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "less"}}, 0},
			{"the CLI in the background", []Proc{{PID: 100, PPID: 1, PGID: 100, TPGID: 100, Comm: "bash"}, {PID: 600, PPID: 100, PGID: 600, TPGID: 100, Comm: "claude"}}, 0},
		} {
			pass := observerAt(t, fakeTable{procs: c.procs}, &now, nil).Begin()
			if got := pass.FrontAI(Target{Key: "t-a-1", ShellPID: 100}); got != c.want {
				t.Errorf("%s: %d, want %d", c.name, got, c.want)
			}
		}
		pass := observerAt(t, fakeTable{procs: []Proc{shell}}, &now, nil).Begin()
		if got := pass.FrontAI(Target{Key: "t-a-1", ShellPID: 999}); got != 0 {
			t.Errorf("a terminal whose process is gone: %d", got)
		}
	})
}

func TestFrontGroup(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "bash"}
	group := func(procs []Proc, target Target) []int {
		return observerAt(t, fakeTable{procs: procs}, &now, nil).Begin().FrontGroup(target)
	}

	t.Run("[TC-PDAUTO-299] a launcher and the CLI it runs are one group in front: both PIDs, whichever a hook names", func(t *testing.T) {
		procs := []Proc{shell, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "env"}, {PID: 650, PPID: 600, PGID: 600, TPGID: 600, Comm: "claude"}}
		if got := group(procs, Target{Key: "t-a-1", ShellPID: 100}); !slices.Equal(got, []int{600, 650}) {
			t.Fatalf("launcher and child: %v, want [600 650]", got)
		}
		// The group the terminal reports wins over the shell's own view.
		if got := group(procs, Target{Key: "t-a-1", ShellPID: 100, ForegroundPgid: 600}); !slices.Equal(got, []int{600, 650}) {
			t.Fatalf("reported group: %v, want [600 650]", got)
		}
	})

	t.Run("[TC-PDAUTO-299] a pane whose own process is the CLI is the CLI in front, which FrontAI does not name", func(t *testing.T) {
		procs := []Proc{{PID: 700, PPID: 1, PGID: 700, TPGID: 700, Comm: "claude"}}
		pass := observerAt(t, fakeTable{procs: procs}, &now, nil).Begin()
		target := Target{Key: "t-a-2", ShellPID: 700}
		if got := pass.FrontGroup(target); !slices.Equal(got, []int{700}) {
			t.Fatalf("pane process is the CLI: %v, want [700]", got)
		}
		if got := pass.FrontAI(target); got != 0 {
			t.Fatalf("FrontAI names %d; this case is FrontGroup's alone", got)
		}
	})

	t.Run("[TC-PDAUTO-299] a group in front with no AI program, or no group, is nil: no record may count as the CLI's", func(t *testing.T) {
		for _, c := range []struct {
			name   string
			procs  []Proc
			target Target
		}{
			{"a pager in front", []Proc{shell, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "less"}}, Target{Key: "t-a-1", ShellPID: 100}},
			{"the shell itself in front", []Proc{{PID: 100, PPID: 1, PGID: 100, TPGID: 100, Comm: "bash"}, {PID: 600, PPID: 100, PGID: 600, TPGID: 100, Comm: "claude"}}, Target{Key: "t-a-1", ShellPID: 100}},
			{"a terminal whose process is gone", []Proc{shell}, Target{Key: "t-a-1", ShellPID: 999}},
		} {
			if got := group(c.procs, c.target); got != nil {
				t.Errorf("%s: %v, want nil", c.name, got)
			}
		}
	})
}

func TestOwnAI(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	own := Proc{PID: 700, PPID: 1, PGID: 700, TPGID: 700, Comm: "codex"}
	child := Proc{PID: 710, PPID: 700, PGID: 700, TPGID: 700, Comm: "codex"}
	// first is a first process with another group in front of it.
	first := func(comm string) Proc { return Proc{PID: 700, PPID: 1, PGID: 700, TPGID: 710, Comm: comm} }
	front := func(comm string) Proc { return Proc{PID: 710, PPID: 700, PGID: 710, TPGID: 710, Comm: comm} }

	t.Run("[TC-PDCOORD-329] a terminal's first process is named only when it is the CLI in front", func(t *testing.T) {
		for _, c := range []struct {
			name         string
			procs        []Proc
			argv         map[int][]string
			own, started int
		}{
			{"the CLI itself", []Proc{own}, nil, 700, 0},
			{"the CLI with a helper of its own name", []Proc{own, child}, nil, 700, 710},
			{"an interpreter that runs the CLI's script", []Proc{{PID: 700, PPID: 1, PGID: 700, TPGID: 700, Comm: "node"}, child}, map[int][]string{700: {"node", "/usr/bin/codex"}}, 700, 710},
			{"a launcher the profile does not know", []Proc{{PID: 700, PPID: 1, PGID: 700, TPGID: 700, Comm: "sh"}, child}, nil, 0, 710},
			{"a shell that ran the CLI", []Proc{first("bash"), front("codex")}, nil, 0, 710},
			{"the CLI behind another program", []Proc{first("codex"), front("less")}, nil, 0, 0},
			{"the CLI behind another CLI", []Proc{first("codex"), front("claude")}, nil, 0, 710},
			{"a program that is not an AI CLI", []Proc{{PID: 700, PPID: 1, PGID: 700, TPGID: 700, Comm: "less"}}, nil, 0, 0},
		} {
			pass := observerAt(t, fakeTable{procs: c.procs, argv: c.argv}, &now, nil).Begin()
			target := Target{Key: "t-a-3", ShellPID: 700}
			if got := pass.OwnAI(target); got != c.own {
				t.Errorf("%s: %d, want %d", c.name, got, c.own)
			}
			// What a start takes for the CLI it ran is another answer.
			if got := pass.FrontAI(target); got != c.started {
				t.Errorf("%s: FrontAI %d, want %d", c.name, got, c.started)
			}
		}
		pass := observerAt(t, fakeTable{procs: []Proc{own}}, &now, nil).Begin()
		for name, target := range map[string]Target{"its process is gone": {ShellPID: 999}, "no process": {}, "another group in front": {ShellPID: 700, ForegroundPgid: 999}} {
			if got := pass.OwnAI(target); got != 0 {
				t.Errorf("%s: %d", name, got)
			}
		}
	})
}
