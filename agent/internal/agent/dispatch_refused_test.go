package agent

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// The order and the payloads of the hooks below are Claude Code 2.1.351's, as a
// lab tracker logged them on 2026-12-17 in the try where the stop key refused a
// question (prompt submitted, then PreToolUse and PermissionRequest for Bash 46
// ms apart, the question drawn 11 ms before its PermissionRequest and gone 0.09 s
// later, and no hook at all after the key until the CLI ended). The payload
// fields are the ones ParseHook reads from a real PermissionRequest (tool_name,
// tool_input, permission_mode; a PermissionRequest carries no tool_use_id).
const (
	refusedPrompt     = `{"hook_event_name":"UserPromptSubmit","prompt":"LAB:race-claude DLY=0.8"}`
	refusedPreTool    = `{"hook_event_name":"PreToolUse","tool_use_id":"tu-1","tool_name":"Bash","tool_input":{"command":"ls"},"permission_mode":"default"}`
	refusedPermission = `{"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"ls"},"permission_mode":"default"}`
	refusedKey        = "t-1-race"
)

// raceTarget is a session whose CLI works on screen until the stop key, then is
// idle, the way Claude Code drew it. Each event runs as the step it names takes
// place: "press" as the key goes in, "look<N>" during the Nth look (0 first).
type raceTarget struct {
	mu     sync.Mutex
	looks  int
	writes []string
	events map[string]func()
	// unseen has the looks after the key tell no CLI in front (aiPID 0, no
	// foreground group), as a process table that could not be read does.
	unseen bool
	// seenAs changes each look after the key, as another process table would show it.
	seenAs func(*dispatchLook)
}

func (r *raceTarget) look(context.Context) (dispatchLook, error) {
	r.mu.Lock()
	index := r.looks
	r.looks++
	r.mu.Unlock()
	if event := r.events["look"+string(rune('0'+index))]; event != nil {
		event()
	}
	state := "busy"
	if index > 0 {
		state = "idle"
	}
	look := at(state, "claude")
	look.key, look.front = refusedKey, []int{600}
	if r.unseen && index > 0 {
		look.aiPID, look.aiBefore, look.front = 0, 0, nil
	}
	if r.seenAs != nil && index > 0 {
		r.seenAs(&look)
	}
	return look, nil
}

func (r *raceTarget) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.writes = append(r.writes, text)
	return nil
}

func (r *raceTarget) press(ctx context.Context, seen dispatchLook, key string) error {
	if event := r.events["press"]; event != nil {
		event()
	}
	return r.write(ctx, seen, "key:"+key, false, false)
}

// hooked is a dispatcher whose observer reads hook records from a store of its
// own, and a function that records one Claude Code hook event in it now, from the
// CLI the looks show in front (PID 600, `at`).
func hooked(t *testing.T) (dispatcher, func(payload string)) {
	t.Helper()
	d, applyAs := hookedAs(t)
	return d, func(payload string) { applyAs(payload, 600) }
}

// hookedAs is hooked with the function taking the PID of the CLI whose hook ran.
func hookedAs(t *testing.T) (dispatcher, func(payload string, pid int)) {
	t.Helper()
	d, applyAt := hookedAt(t)
	return d, func(payload string, pid int) { applyAt(payload, pid, time.Now()) }
}

// hookedAt is hookedAs with the function also taking when the hook ran: a hook
// that ran at that time and reached its record now.
func hookedAt(t *testing.T) (dispatcher, func(payload string, pid int, ran time.Time)) {
	t.Helper()
	store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "hooks")}
	d := quick()
	d.observer = activity.NewObserver(activity.Options{Hooks: store, Now: time.Now, TranscriptRoots: []string{}})
	apply := func(payload string, pid int, ran time.Time) {
		update, ok := activity.ParseHook("claude", []byte(payload))
		if !ok {
			t.Fatalf("not a hook payload: %s", payload)
		}
		if err := store.Apply(refusedKey, "claude", update, pid, ran.UnixMilli()); err != nil {
			t.Fatal(err)
		}
	}
	return d, apply
}

func TestInterruptRefusedQuestion(t *testing.T) {
	ctx := context.Background()

	t.Run("[TC-PDAUTO-264] a question the hook reported as the stop key went in, and the screen never showed, is a refused question", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		apply(refusedPreTool)
		session := &raceTarget{events: map[string]func(){"press": func() { apply(refusedPermission) }}}
		seen, err := d.interrupt(ctx, session, "claude", true)
		codeIs(t, err, "QUESTION_REFUSED")
		if _, message := codeOf(err); !strings.HasSuffix(message, "(Bash)") {
			t.Fatalf("the message does not name the tool: %q", message)
		}
		if strings.Join(session.writes, "|") != "key:escape" || seen.state() != "idle" {
			t.Fatalf("writes %q, ended %s", session.writes, seen.state())
		}
	})

	t.Run("[TC-PDAUTO-264] a tool name that is not plain is left out of the message", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		odd := strings.Replace(refusedPermission, `"Bash"`, `"Bash (x)"`, 1)
		session := &raceTarget{events: map[string]func(){"press": func() { apply(odd) }}}
		_, err := d.interrupt(ctx, session, "claude", true)
		codeIs(t, err, "QUESTION_REFUSED")
		if _, message := codeOf(err); strings.Contains(message, "(") {
			t.Fatalf("an odd tool name went into the message: %q", message)
		}
	})

	t.Run("[TC-PDAUTO-266] a question reported once the CLI was idle again is not one the key refused", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		apply(refusedPreTool)
		// The look that sees the CLI idle has begun; the question comes after it (2 ms, so the
		// millisecond of the record is past the look's).
		session := &raceTarget{events: map[string]func(){"look1": func() { time.Sleep(2 * time.Millisecond); apply(refusedPermission) }}}
		_, err := d.interrupt(ctx, session, "claude", true)
		codeIs(t, err, "ok")
	})

	t.Run("[TC-PDAUTO-266] a question reported well before the look before the key is not one the key refused", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		apply(refusedPermission)
		time.Sleep(askLead + 50*time.Millisecond)
		_, err := d.interrupt(ctx, &raceTarget{}, "claude", true)
		codeIs(t, err, "ok")
	})

	t.Run("[TC-PDAUTO-294] a question in the record of another process than the CLI in front is not one the key refused", func(t *testing.T) {
		d, apply := hookedAs(t)
		apply(refusedPrompt, 600)
		apply(refusedPreTool, 600)
		// An earlier CLI in the same terminal (PID 599) left its question in the record as the key went
		// in: the CLI the looks show (600) asked nothing.
		session := &raceTarget{events: map[string]func(){"press": func() { apply(refusedPermission, 599) }}}
		_, err := d.interrupt(ctx, session, "claude", true)
		codeIs(t, err, "ok")

		// The same record from the CLI in front is a refused question: the test sees one when there is one.
		d, apply = hookedAs(t)
		apply(refusedPrompt, 600)
		session = &raceTarget{events: map[string]func(){"press": func() { apply(refusedPermission, 600) }}}
		_, err = d.interrupt(ctx, session, "claude", true)
		codeIs(t, err, "QUESTION_REFUSED")
	})

	t.Run("[TC-PDAUTO-267] no hook record, a record with no question, or a stop that may refuse questions: the answer is as before", func(t *testing.T) {
		bare := quick()
		bare.observer = activity.NewObserver(activity.Options{Now: time.Now, TranscriptRoots: []string{}})
		_, err := bare.interrupt(ctx, &raceTarget{}, "claude", true)
		codeIs(t, err, "ok")

		d, apply := hooked(t)
		apply(refusedPrompt)
		_, err = d.interrupt(ctx, &raceTarget{events: map[string]func(){"press": func() { apply(refusedPreTool) }}}, "claude", true)
		codeIs(t, err, "ok")

		d, apply = hooked(t)
		apply(refusedPrompt)
		// Without busyOnly (a run's cancel) the key is meant to refuse whatever is asked.
		_, err = d.interrupt(ctx, &raceTarget{events: map[string]func(){"press": func() { apply(refusedPermission) }}}, "claude", false)
		codeIs(t, err, "ok")
	})
}

// refusedInterrupt is the Interrupt Claude Code sends when the stop key closes a
// permission dialog, and stoppedInterrupt the one for the key on a turn: the
// fields of 2.1.345 and 2.1.346 (2026-12-13), less the session's own.
const (
	refusedInterrupt = `{"hook_event_name":"Interrupt","source":"user","reason":"permission_denied","via":"terminal","permission_mode":"default"}`
	stoppedInterrupt = `{"hook_event_name":"Interrupt","source":"user","reason":"stop","via":"terminal","permission_mode":"default"}`
)

func TestInterruptRefusedByInterruptHook(t *testing.T) {
	ctx := context.Background()

	// Try 36 (2026-12-17): the question at T, the key at T+25 ms, the Interrupt at T+60 ms
	// and the look that sees the CLI idle at T+72 ms.
	race := func(apply func(string), interrupt string) *raceTarget {
		return &raceTarget{events: map[string]func(){
			"look0": func() { apply(refusedPermission); time.Sleep(25 * time.Millisecond) },
			"press": func() { time.Sleep(35 * time.Millisecond); apply(interrupt); time.Sleep(12 * time.Millisecond) },
		}}
	}

	t.Run("[TC-PDAUTO-300] the stop key closed the question and the CLI sent only Interrupt(permission_denied): a refused question", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		apply(refusedPreTool)
		_, err := d.interrupt(ctx, race(apply, refusedInterrupt), "claude", true)
		codeIs(t, err, "QUESTION_REFUSED")
		if _, message := codeOf(err); !strings.HasSuffix(message, "(Bash)") {
			t.Fatalf("the message does not name the tool: %q", message)
		}
	})

	t.Run("[TC-PDAUTO-300] the question's hook and the Interrupt reach the record after the idle look: it waits for them", func(t *testing.T) {
		d, apply := hookedAt(t)
		apply(refusedPrompt, 600, time.Now())
		apply(refusedPreTool, 600, time.Now())
		var asked time.Time
		var late sync.WaitGroup
		session := &raceTarget{events: map[string]func(){
			"look0": func() { asked = time.Now(); time.Sleep(25 * time.Millisecond) },
			"look1": func() {
				late.Add(1)
				go func() {
					defer late.Done()
					time.Sleep(30 * time.Millisecond)
					apply(refusedPermission, 600, asked)
					apply(refusedInterrupt, 600, time.Now())
				}()
			},
		}}
		_, err := d.interrupt(ctx, session, "claude", true)
		late.Wait()
		codeIs(t, err, "QUESTION_REFUSED")
	})

	// Try 20 (2026-12-18, Claude Code 2.1.351): the question was drawn on the screen, but the CLI sent
	// PreToolUse and then the Interrupt, with no PermissionRequest between them. PreToolUse at T, the key
	// at T+25 ms, the Interrupt at T+60 ms.
	unreported := func(apply func(string), interrupt string) *raceTarget {
		return &raceTarget{events: map[string]func(){
			"look0": func() { apply(refusedPreTool); time.Sleep(25 * time.Millisecond) },
			"press": func() { time.Sleep(35 * time.Millisecond); apply(interrupt); time.Sleep(12 * time.Millisecond) },
		}}
	}

	t.Run("[TC-PDAUTO-300] Interrupt(permission_denied) after the key with no PermissionRequest before it: a refused question", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		_, err := d.interrupt(ctx, unreported(apply, refusedInterrupt), "claude", true)
		codeIs(t, err, "QUESTION_REFUSED")
		if _, message := codeOf(err); strings.HasSuffix(message, ")") {
			t.Fatalf("no hook named a tool, yet the message names one: %q", message)
		}

		// No record at all before the Interrupt: its reason alone says a question was denied.
		d, apply = hooked(t)
		_, err = d.interrupt(ctx, &raceTarget{events: map[string]func(){
			"press": func() { time.Sleep(35 * time.Millisecond); apply(refusedInterrupt); time.Sleep(12 * time.Millisecond) },
		}}, "claude", true)
		codeIs(t, err, "QUESTION_REFUSED")

		// The Interrupt reaches the record only after the look that saw the CLI idle: it is waited for, and
		// its own time, later than that look, still places it after the key.
		d, apply = hooked(t)
		apply(refusedPrompt)
		apply(refusedPreTool)
		var late sync.WaitGroup
		_, err = d.interrupt(ctx, &raceTarget{events: map[string]func(){
			// The record before the key is older than the key: in the same millisecond it would say the record spoke after it.
			"look0": func() { time.Sleep(25 * time.Millisecond) },
			"look1": func() {
				late.Add(1)
				go func() {
					defer late.Done()
					time.Sleep(30 * time.Millisecond)
					apply(refusedInterrupt)
				}()
			},
		}}, "claude", true)
		late.Wait()
		codeIs(t, err, "QUESTION_REFUSED")
	})

	t.Run("[TC-PDAUTO-300] PreToolUse, the key, then Interrupt(stop): the turn stopped, not a refused question", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		_, err := d.interrupt(ctx, unreported(apply, stoppedInterrupt), "claude", true)
		codeIs(t, err, "ok")
	})

	t.Run("[TC-PDAUTO-300] the dispatch's time runs out while it waits for the hook: not ok, a person decides", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		apply(refusedPreTool)
		short, cancel := context.WithCancel(ctx)
		defer cancel()
		session := &raceTarget{events: map[string]func(){
			"look0": func() { time.Sleep(25 * time.Millisecond) },
			"look1": func() { time.AfterFunc(20*time.Millisecond, cancel) },
		}}
		_, err := d.interrupt(short, session, "claude", true)
		codeIs(t, err, "DISPATCH_TIMEOUT")
	})

	t.Run("[TC-PDAUTO-300] an idle look slower than the wait still leaves the whole wait for the hook after it", func(t *testing.T) {
		d, apply := hookedAt(t)
		apply(refusedPrompt, 600, time.Now())
		apply(refusedPreTool, 600, time.Now())
		var asked time.Time
		var late sync.WaitGroup
		session := &raceTarget{events: map[string]func(){
			"look0": func() { asked = time.Now(); time.Sleep(25 * time.Millisecond) },
			"look1": func() {
				// A screen read that took longer than the whole wait.
				time.Sleep(d.askHookWait + 50*time.Millisecond)
				late.Add(1)
				go func() {
					defer late.Done()
					time.Sleep(30 * time.Millisecond)
					apply(refusedPermission, 600, asked)
					apply(refusedInterrupt, 600, time.Now())
				}()
			},
		}}
		_, err := d.interrupt(ctx, session, "claude", true)
		late.Wait()
		codeIs(t, err, "QUESTION_REFUSED")
	})

	t.Run("[TC-PDAUTO-300] an Interrupt for another reason is the turn stopped, not a refused question", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		apply(refusedPreTool)
		began := time.Now()
		_, err := d.interrupt(ctx, &raceTarget{events: map[string]func(){
			"press": func() { time.Sleep(35 * time.Millisecond); apply(stoppedInterrupt); time.Sleep(12 * time.Millisecond) },
		}}, "claude", true)
		codeIs(t, err, "ok")
		// The record spoke after the key: nothing is left to wait for.
		if waited := time.Since(began); waited >= 47*time.Millisecond+d.askHookWait {
			t.Fatalf("waited %s for a hook that had come", waited)
		}

		// A question was open and the Interrupt says the turn was stopped, not the question refused.
		d, apply = hooked(t)
		apply(refusedPrompt)
		_, err = d.interrupt(ctx, race(apply, stoppedInterrupt), "claude", true)
		codeIs(t, err, "ok")
	})
}

func TestInterruptRefusedCLIInFront(t *testing.T) {
	ctx := context.Background()

	t.Run("[TC-PDAUTO-299] the pane's own process is the CLI: its record is the CLI in front's", func(t *testing.T) {
		d, apply := hooked(t)
		apply(refusedPrompt)
		// No shell ran the CLI, so no process is named in front; its group is the CLI.
		session := &raceTarget{seenAs: func(look *dispatchLook) { look.aiPID, look.aiBefore = 0, 0 }, events: map[string]func(){"press": func() { apply(refusedPermission) }}}
		_, err := d.interrupt(ctx, session, "claude", true)
		codeIs(t, err, "QUESTION_REFUSED")
	})

	t.Run("[TC-PDAUTO-299] a launcher and the CLI it runs: the hook names the child, the look the launcher", func(t *testing.T) {
		d, apply := hookedAs(t)
		apply(refusedPrompt, 601)
		session := &raceTarget{seenAs: func(look *dispatchLook) { look.front = []int{600, 601} }, events: map[string]func(){"press": func() { apply(refusedPermission, 601) }}}
		_, err := d.interrupt(ctx, session, "claude", true)
		codeIs(t, err, "QUESTION_REFUSED")

		// A process outside the group in front is still another CLI's.
		d, apply = hookedAs(t)
		apply(refusedPrompt, 602)
		session = &raceTarget{seenAs: func(look *dispatchLook) { look.front = []int{600, 601} }, events: map[string]func(){"press": func() { apply(refusedPermission, 602) }}}
		_, err = d.interrupt(ctx, session, "claude", true)
		codeIs(t, err, "ok")
	})

	t.Run("[TC-PDAUTO-299] no CLI could be told in front and a question is open: refused, so nothing is typed into it", func(t *testing.T) {
		d, apply := hookedAs(t)
		apply(refusedPrompt, 600)
		session := &raceTarget{unseen: true, events: map[string]func(){"press": func() { apply(refusedPermission, 600) }}}
		_, err := d.interrupt(ctx, session, "claude", true)
		codeIs(t, err, "QUESTION_REFUSED")
	})
}
