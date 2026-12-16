package activity

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

// ownRig is one terminal with an AI CLI in it, its real hook records, and the
// observer, on a clock the test moves.
type ownRig struct {
	t        *testing.T
	clock    time.Time
	procs    []Proc
	store    *HookStore
	observer *Observer
	adapter  string
	pid      int
	seq      int64
}

const ownKey = "n-own"

func newOwnRig(t *testing.T, adapter string) *ownRig {
	r := &ownRig{t: t, clock: time.Unix(1_784_000_000, 0), store: &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}, adapter: adapter}
	r.runCLI(600)
	r.startAgent()
	r.wait(time.Minute)
	return r
}

// runCLI puts a new run of the CLI in the terminal's foreground.
func (r *ownRig) runCLI(pid int) {
	r.pid = pid
	r.procs = []Proc{{PID: 100, PPID: 1, PGID: 100, TPGID: pid, Comm: "zsh"}, {PID: pid, PPID: 100, PGID: pid, TPGID: pid, Comm: r.adapter}}
}

// startAgent starts the agent, again when it ran: it remembers nothing.
func (r *ownRig) startAgent() {
	r.observer = NewObserver(Options{
		Snapshot: func() (Table, bool) { return fakeTable{procs: r.procs}.snapshot() },
		Hooks:    r.store, Now: func() time.Time { return r.clock }, TranscriptRoots: []string{},
	})
}

func (r *ownRig) wait(d time.Duration) { r.clock = r.clock.Add(d) }

// prompt is a prompt the CLI takes now, as its hook reports it.
func (r *ownRig) prompt() time.Time {
	r.t.Helper()
	payload, err := json.Marshal(map[string]string{"hook_event_name": "UserPromptSubmit", "prompt": "go on"})
	if err != nil {
		r.t.Fatal(err)
	}
	update, ok := ParseHook(r.adapter, payload)
	if !ok {
		r.t.Fatal("the prompt's hook was not understood")
	}
	r.seq++
	if err := r.store.ApplyAt(ownKey, r.adapter, update, r.pid, r.clock.UnixMilli(), r.seq); err != nil {
		r.t.Fatal(err)
	}
	return r.clock
}

// look is one pass over the terminal: the second a person's input was in, 0 for
// none. during runs while the pass reads the screen, after it read the record.
func (r *ownRig) look(during ...func()) int64 {
	pass := r.observer.Begin()
	defer pass.End()
	got := pass.Observe(Target{Key: ownKey, ShellPID: 100, Screen: func() (Screen, bool) {
		for _, run := range during {
			run()
		}
		return Screen{Lines: []string{"compacting"}}, true
	}})
	if got == nil || got.HumanInputAt == nil {
		return 0
	}
	return *got.HumanInputAt
}

// send is one dispatch: its look, the paste and Enter, the look that confirms.
func (r *ownRig) send() {
	r.t.Helper()
	r.look()
	done := r.observer.OwnPrompt(ownKey)
	r.wait(700 * time.Millisecond)
	r.prompt()
	r.wait(300 * time.Millisecond)
	r.look()
	done()
}

// nobody fails when a person's input is reported.
func (r *ownRig) nobody(when string) {
	r.t.Helper()
	if got := r.look(); got != 0 {
		r.t.Fatalf("%s: a person's input at %s, and nobody typed", when, time.Unix(got, 0).UTC().Format(time.TimeOnly))
	}
}

// person fails unless the person's prompt at is the one reported.
func (r *ownRig) person(when string, at time.Time) {
	r.t.Helper()
	if got := r.look(); got != at.Unix() {
		r.t.Fatalf("%s: the person's prompt of %s was reported as %s", when, at.UTC().Format(time.TimeOnly), time.Unix(got, 0).UTC().Format(time.TimeOnly))
	}
}

// personAfter is nobody so far, and then a person's prompt that has to be
// reported: what a dispatch sent must not hide it.
func (r *ownRig) personAfter(when string) {
	r.t.Helper()
	r.nobody(when)
	r.wait(30 * time.Second)
	r.person(when, r.prompt())
}

func TestOwnPromptsStayOwn(t *testing.T) {
	for _, adapter := range []string{"claude", "codex"} {
		t.Run("[TC-PDAGENT-452] a second dispatch over ten minutes after the first reports nobody, and a person after it is reported: "+adapter, func(t *testing.T) {
			r := newOwnRig(t, adapter)
			r.send()
			r.nobody("after the first")
			r.wait(40 * time.Minute)
			r.send()
			r.personAfter("after the second")
		})
	}

	t.Run("[TC-PDAGENT-452] a person's prompt between two dispatches is reported, before the second and after it", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		r.send()
		r.wait(20 * time.Minute)
		at := r.prompt()
		r.person("between", at)
		r.wait(time.Minute)
		r.send()
		r.person("after the second", at)
	})

	t.Run("[TC-PDAGENT-453] twelve dispatches eleven minutes apart report nobody, also once the record drops the oldest", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		for i := range 12 {
			r.wait(11 * time.Minute)
			r.send()
			r.nobody(fmt.Sprintf("dispatch %d", i+1))
		}
		if record, ok := r.store.Read(ownKey); !ok || record.Dropped == nil || len(record.Prompts()) != promptsKept+1 {
			t.Fatalf("the record dropped no prompt: %+v", record)
		}
		r.personAfter("after the twelfth")
	})

	t.Run("[TC-PDAGENT-453] a pass that read the record before a prompt left it, and judges after a pass that read it since, reports nobody", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		for range promptsKept + 1 {
			r.wait(11 * time.Minute)
			r.send()
		}
		// A heartbeat's pass is reading the screen while a dispatch goes in.
		r.wait(11 * time.Minute)
		if got := r.look(r.send); got != 0 {
			t.Fatalf("the prompt that left the record became a person's, at %s", time.Unix(got, 0).UTC().Format(time.TimeOnly))
		}
		r.personAfter("after both")
	})

	t.Run("[TC-PDAGENT-454] a person's prompt keeps its time however many dispatches follow", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		at := r.prompt()
		r.person("at first", at)
		for i := range 4 {
			r.wait(11 * time.Minute)
			r.send()
			r.person(fmt.Sprintf("after dispatch %d", i+1), at)
		}
	})

	t.Run("[TC-PDAGENT-455] an agent started again takes no earlier prompt for a person's, nor its own after that", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		r.send()
		r.wait(20 * time.Minute)
		r.send()
		r.wait(time.Second)
		r.startAgent()
		r.wait(time.Second)
		r.nobody("the first pass of the new agent")
		for i := range 2 {
			r.wait(11 * time.Minute)
			r.send()
			r.nobody(fmt.Sprintf("its dispatch %d", i+1))
		}
		r.personAfter("after them")
	})

	t.Run("[TC-PDAGENT-456] a session unseen for over ten minutes comes back with its dispatches still the agent's", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		r.send()
		r.wait(11 * time.Minute)
		r.send()
		for range 12 {
			r.wait(time.Minute)
			r.observer.Begin().End()
		}
		r.personAfter("seen again")
	})

	t.Run("[TC-PDAGENT-457] another process that reads as the CLI coming and going changes nothing", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		r.send()
		r.wait(11 * time.Minute)
		r.send()
		alone := r.procs
		r.procs = []Proc{alone[0], {PID: 599, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}, alone[1]}
		r.wait(time.Second)
		r.nobody("with the other process")
		r.procs = alone
		r.wait(time.Second)
		r.personAfter("without it again")
	})

	t.Run("[TC-PDAGENT-458] two dispatches that overlap both end, and a person after them is reported", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		// The second one to open forgets this one, so the places of the others move.
		r.observer.OwnPrompt(ownKey)()
		r.wait(forgetAfter - time.Second)
		first := r.observer.OwnPrompt(ownKey)
		r.wait(2 * time.Second)
		second := r.observer.OwnPrompt(ownKey)
		if open := r.observer.own[ownKey].windows; len(open) != 2 {
			t.Fatalf("%d windows, want the two that are open", len(open))
		}
		r.prompt()
		r.wait(time.Second)
		second()
		first()
		r.nobody("their own prompt")
		r.wait(30 * time.Minute)
		r.personAfter("half an hour later")
	})

	t.Run("[TC-PDAGENT-459] a new run of the CLI starts without the old one's prompts", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		r.send()
		r.wait(11 * time.Minute)
		r.send()
		r.nobody("the old run")
		if kept := len(r.observer.own[ownKey].marks); kept != 2 {
			t.Fatalf("%d prompts remembered, want the 2 of this run", kept)
		}
		r.runCLI(700)
		r.wait(11 * time.Minute)
		r.send()
		r.wait(2 * ownMarkGrace)
		r.nobody("the new run")
		if kept := len(r.observer.own[ownKey].marks); kept != 1 {
			t.Fatalf("%d prompts remembered, want the 1 of the new run", kept)
		}
		r.wait(11 * time.Minute)
		r.send()
		r.personAfter("the new run's second dispatch")
	})

	t.Run("[TC-PDAGENT-459] a terminal unused for a day is forgotten, and one in use is not", func(t *testing.T) {
		r := newOwnRig(t, "claude")
		r.send()
		for range 30 {
			r.wait(time.Hour)
			r.look()
		}
		if r.observer.own[ownKey] == nil {
			t.Fatal("a terminal looked at every hour was forgotten")
		}
		r.wait(ownForget)
		r.observer.Begin().End()
		if r.observer.own[ownKey] == nil {
			t.Fatal("forgotten within the day")
		}
		r.wait(time.Second)
		r.observer.Begin().End()
		if left := len(r.observer.own); left != 0 {
			t.Fatalf("%d terminals remembered after a day unused", left)
		}
	})
}
