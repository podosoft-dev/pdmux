package agent

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// scripted is a session that answers looks from a script (the last one repeats)
// and records what was written.
type scripted struct {
	mu      sync.Mutex
	looks   []dispatchLook
	writes  []string
	refuse  map[int]error
	looked  int
	written int
}

func (s *scripted) look(context.Context) (dispatchLook, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	index := min(s.looked, len(s.looks)-1)
	s.looked++
	return s.looks[index], nil
}

// press records a key as "key:<name>" among the writes, so order shows.
func (s *scripted) press(ctx context.Context, seen dispatchLook, key string) error {
	return s.write(ctx, seen, "key:"+key, false, false)
}

func (s *scripted) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	index := s.written
	s.written++
	if err := s.refuse[index]; err != nil {
		return err
	}
	s.writes = append(s.writes, text)
	return nil
}

// at is a look in state; an AI CLI's is the process 600 its shell ran, and an
// idle one shows its empty input box, as a real one does.
func at(state, profile string) dispatchLook {
	look := dispatchLook{activity: &protocol.MuxActivity{State: state, Source: "screen"}}
	if profile != "" {
		look.activity.Profile = &profile
		look.aiPID, look.aiBefore = 600, 600
	}
	if mark := map[string]string{"claude": "❯ ", "codex": "› "}[profile]; mark != "" && state == activity.StateIdle {
		rule := strings.Repeat("─", 40)
		look.screen = activity.Screen{Lines: []string{"", rule, mark, rule, "  ? for shortcuts"}, CursorX: 2, CursorY: 2}
	}
	return look
}

// starting is a CLI in front that has drawn nothing yet, as a real one is for
// half a second or more before its first question.
func starting(profile string) dispatchLook {
	return at("unknown", profile)
}

func quick() dispatcher {
	profiles := activity.Builtin()
	for i := range profiles {
		if profiles[i].Launch != nil {
			copied := *profiles[i].Launch
			copied.EnterDelay = 0
			profiles[i].Launch = &copied
		}
	}
	return dispatcher{profiles: profiles, verifyFor: 30 * time.Millisecond, pollEvery: time.Millisecond, steadyFor: 5 * time.Millisecond, settleFor: 20 * time.Millisecond, boxFor: 10 * time.Millisecond, keyGap: time.Millisecond, keysSettle: 20 * time.Millisecond, askHookWait: 150 * time.Millisecond, askHookEvery: 2 * time.Millisecond, answerHookWait: 150 * time.Millisecond}
}

// dialog is a CLI asking a question that redraws a while after a key: until
// redraw after the last key it shows asked, then redrawn. Enter after text
// shows answered.
type dialog struct {
	mu                       sync.Mutex
	asked, redrawn, answered dispatchLook
	redraw                   time.Duration
	pressed                  time.Time
	submitted                bool
	writes                   []string
}

func (s *dialog) look(context.Context) (dispatchLook, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case s.submitted:
		return s.answered, nil
	case !s.pressed.IsZero() && time.Since(s.pressed) >= s.redraw:
		return s.redrawn, nil
	}
	return s.asked, nil
}

func (s *dialog) press(_ context.Context, _ dispatchLook, key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writes = append(s.writes, "key:"+key)
	s.pressed = time.Now()
	return nil
}

func (s *dialog) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writes = append(s.writes, text)
	s.submitted = s.submitted || text == "\r"
	return nil
}

// planTable is a shell whose foreground is the Claude Code process 600.
type planTable struct{}

func (planTable) Proc(pid int) (activity.Proc, bool) {
	for _, proc := range planProcs() {
		if proc.PID == pid {
			return proc, true
		}
	}
	return activity.Proc{}, false
}

func (planTable) Members(pgid int) []activity.Proc {
	var members []activity.Proc
	for _, proc := range planProcs() {
		if proc.PGID == pgid {
			members = append(members, proc)
		}
	}
	return members
}

func (planTable) Argv(int) []string { return nil }

func planProcs() []activity.Proc {
	return []activity.Proc{{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}}
}

// planDialog is Claude Code's plan dialog judged by a real observer: the screen
// is the dialog until Enter is pressed and the idle prompt after it, at once.
type planDialog struct {
	observer *activity.Observer
	mu       sync.Mutex
	entered  bool
	writes   []string
}

func (s *planDialog) look(context.Context) (dispatchLook, error) {
	s.mu.Lock()
	lines := []string{" Would you like to proceed?", " ❯ 1. Yes, and use auto mode", "   3. Tell Claude what to change", " ctrl+g to edit in Vim · esc to cancel"}
	if s.entered {
		lines = []string{"❯ ", "  ⏸ plan mode on (shift+tab to cycle)"}
	}
	s.mu.Unlock()
	screen := activity.Screen{Lines: lines}
	judged := s.observer.Begin().Observe(activity.Target{Key: "n-plan", ShellPID: 100, Screen: func() (activity.Screen, bool) { return screen, true }})
	return dispatchLook{activity: judged, screen: screen, key: "n-plan"}, nil
}

func (s *planDialog) press(_ context.Context, _ dispatchLook, key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writes = append(s.writes, "key:"+key)
	s.entered = s.entered || key == "enter"
	return nil
}

func (s *planDialog) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writes = append(s.writes, text)
	return nil
}

func codeIs(t *testing.T, err error, want string) {
	t.Helper()
	got := "ok"
	if err != nil {
		got, _ = codeOf(err)
	}
	if got != want {
		t.Fatalf("want %s, got %s (%v)", want, got, err)
	}
}

func TestDispatchSend(t *testing.T) {
	ctx := context.Background()

	t.Run("[TC-PDAUTO-014] a prompt is pasted, then submitted, into a CLI waiting for one", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{at("idle", "claude"), at("idle", "claude"), at("draft", "claude"), at("busy", "claude")}}
		seen, err := quick().send(ctx, session, "fix issue 3", true)
		codeIs(t, err, "ok")
		if strings.Join(session.writes, "|") != "fix issue 3|\r" || seen.state() != "busy" {
			t.Fatalf("writes %q, ended %s", session.writes, seen.state())
		}
	})

	t.Run("[TC-PDAUTO-014] Enter is pressed again only while the draft still shows", func(t *testing.T) {
		swallowed := &scripted{looks: []dispatchLook{at("idle", "claude"), at("draft", "claude")}}
		// Taken on the second Enter.
		go func() {
			time.Sleep(50 * time.Millisecond)
			swallowed.mu.Lock()
			swallowed.looks = append(swallowed.looks, at("busy", "claude"))
			swallowed.looked = len(swallowed.looks) - 1
			swallowed.mu.Unlock()
		}()
		_, err := quick().send(ctx, swallowed, "hello", true)
		codeIs(t, err, "ok")
		if strings.Join(swallowed.writes, "|") != "hello|\r|\r" {
			t.Fatalf("writes %q", swallowed.writes)
		}

		taken := &scripted{looks: []dispatchLook{at("idle", "claude"), at("draft", "claude"), at("idle", "claude")}}
		_, err = quick().send(ctx, taken, "/clear", true)
		codeIs(t, err, "ok")
		if strings.Join(taken.writes, "|") != "/clear|\r" {
			t.Fatalf("a prompt the CLI took got a second Enter: %q", taken.writes)
		}

		stuck := &scripted{looks: []dispatchLook{at("idle", "claude"), at("draft", "claude")}}
		_, err = quick().send(ctx, stuck, "hello", true)
		codeIs(t, err, "SUBMIT_UNCONFIRMED")
		if strings.Join(stuck.writes, "|") != "hello|\r|\r" {
			t.Fatalf("Enter pressed other than twice: %q", stuck.writes)
		}

		// The first Enter went in and the pane changed before the second (a person scrolled it):
		// the refusal is the pane's, and a CLI that took the first Enter late runs the prompt.
		// The server must not read this refusal as "nothing was typed" (runNote, workflow engine).
		scrolled := &scripted{looks: []dispatchLook{at("idle", "claude"), at("draft", "claude")}, refuse: map[int]error{2: refuse("TMUX_PANE_IN_MODE", "The pane is in copy mode")}}
		_, err = quick().send(ctx, scrolled, "hello", true)
		codeIs(t, err, "TMUX_PANE_IN_MODE")
		if strings.Join(scrolled.writes, "|") != "hello|\r" {
			t.Fatalf("writes %q, want the paste and the first Enter", scrolled.writes)
		}
	})

	t.Run("[TC-PDAUTO-014] without submit the prompt stays in the input box", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{at("idle", "codex"), at("draft", "codex")}}
		seen, err := quick().send(ctx, session, "review this", false)
		codeIs(t, err, "ok")
		if strings.Join(session.writes, "|") != "review this" || seen.state() != "draft" {
			t.Fatalf("writes %q, ended %s", session.writes, seen.state())
		}
	})

	t.Run("[TC-PDAUTO-013] nothing is written into a session that is not waiting for a prompt", func(t *testing.T) {
		for _, look := range []dispatchLook{at("busy", "claude"), at("waiting", "claude"), at("draft", "claude"), at("shell", ""), at("program", ""), {}} {
			session := &scripted{looks: []dispatchLook{look}}
			_, err := quick().send(ctx, session, "hello", true)
			want := "NOT_READY"
			if look.activity == nil {
				want = "NOT_JUDGED"
			}
			codeIs(t, err, want)
			if len(session.writes) != 0 {
				t.Fatalf("%s: wrote %q", look.state(), session.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-013] a screen that only redrew is looked at again, a moved session is not written to", func(t *testing.T) {
		redrew := &scripted{
			looks:  []dispatchLook{at("idle", "claude"), at("idle", "claude"), at("draft", "claude"), at("busy", "claude")},
			refuse: map[int]error{0: errors.New("SEND_OUTPUT_CHANGED")},
		}
		_, err := quick().send(ctx, redrew, "hello", true)
		codeIs(t, err, "ok")
		if strings.Join(redrew.writes, "|") != "hello|\r" {
			t.Fatalf("writes %q", redrew.writes)
		}

		started := &scripted{
			looks:  []dispatchLook{at("idle", "claude"), at("busy", "claude")},
			refuse: map[int]error{0: errors.New("SEND_OUTPUT_CHANGED")},
		}
		_, err = quick().send(ctx, started, "hello", true)
		codeIs(t, err, "NOT_READY")
		if len(started.writes) != 0 {
			t.Fatalf("wrote %q into a CLI that started working", started.writes)
		}

		typed := &scripted{looks: []dispatchLook{at("idle", "claude")}, refuse: map[int]error{0: errors.New("SEND_INPUT_CHANGED")}}
		_, err = quick().send(ctx, typed, "hello", true)
		codeIs(t, err, "SEND_INPUT_CHANGED")
	})

	t.Run("[TC-PDAUTO-014] Enter waits for the pasted text to show, and is not pressed when it never does", func(t *testing.T) {
		late := &scripted{looks: []dispatchLook{at("idle", "claude"), at("idle", "claude"), at("idle", "claude"), at("draft", "claude"), at("busy", "claude")}}
		_, err := quick().send(ctx, late, "hello", true)
		codeIs(t, err, "ok")
		if strings.Join(late.writes, "|") != "hello|\r" {
			t.Fatalf("writes %q", late.writes)
		}
		lost := &scripted{looks: []dispatchLook{at("idle", "claude")}}
		_, err = quick().send(ctx, lost, "hello", true)
		codeIs(t, err, "PASTE_UNCONFIRMED")
		moved := &scripted{looks: []dispatchLook{at("idle", "claude"), at("waiting", "claude")}}
		_, err = quick().send(ctx, moved, "hello", true)
		codeIs(t, err, "PASTE_UNCONFIRMED")
		for _, session := range []*scripted{lost, moved} {
			if strings.Join(session.writes, "|") != "hello" {
				t.Fatalf("Enter pressed without a visible draft: %q", session.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-014] several lines go only where they arrive as one paste", func(t *testing.T) {
		unknown := &scripted{looks: []dispatchLook{at("idle", "custom")}}
		_, err := quick().send(ctx, unknown, "one\ntwo", true)
		codeIs(t, err, "SEND_MULTILINE_UNMARKED")
		marked := at("idle", "custom")
		marked.paste = true
		pasted := &scripted{looks: []dispatchLook{marked, at("draft", "custom"), at("busy", "custom")}}
		_, err = quick().send(ctx, pasted, "one\ntwo", true)
		codeIs(t, err, "ok")
		_, err = quick().send(ctx, &scripted{looks: []dispatchLook{at("idle", "claude")}}, strings.Repeat("a", protocol.DispatchTextMax+1), true)
		codeIs(t, err, "SEND_TOO_LONG")
	})
}

// asking is a waiting look whose hooks report a question; label tells two apart.
func asking(profile, label string) dispatchLook {
	look := at("waiting", profile)
	ask := protocol.NewMuxAsk()
	ask.Kind, ask.Text = "question", label
	look.activity.Ask = &ask
	return look
}

func TestDispatchKeys(t *testing.T) {
	// Bounded, so a key that is never pressed fails the run instead of hanging it.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	t.Run("[TC-PDAUTO-030] keys are pressed in order, then the text, then Enter, and the answer is the question changing", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{asking("claude", "Which?"), asking("claude", "Which?"), asking("claude", "Which?"), asking("claude", "Which?"), at("busy", "claude")}}
		seen, err := quick().keys(ctx, session, []string{"down", "down", "enter"}, "", true, "claude")
		codeIs(t, err, "ok")
		if strings.Join(session.writes, "|") != "key:down|key:down|key:enter" || seen.state() != "busy" {
			t.Fatalf("writes %q, ended %s", session.writes, seen.state())
		}

		// An "other" answer: keys that only move the cursor to the text row leave the
		// question asked, the text goes in on that row, Enter submits.
		typed := &dialog{asked: asking("claude", "Which?"), redrawn: asking("claude", "Which?"), answered: at("busy", "claude"), redraw: time.Millisecond}
		_, err = quick().keys(ctx, typed, []string{"down", "down"}, "use the cache", true, "")
		codeIs(t, err, "ok")
		if strings.Join(typed.writes, "|") != "key:down|key:down|use the cache|\r" {
			t.Fatalf("writes %q", typed.writes)
		}

		// The keys already answered: the text is not typed into what comes next, and the
		// answer says so instead of reporting success. The keys stay pressed.
		answered := &scripted{looks: []dispatchLook{asking("claude", "Which?"), at("busy", "claude")}}
		answeredLook, err := quick().keys(ctx, answered, []string{"1"}, "and more", true, "")
		codeIs(t, err, "KEYS_TEXT_UNWRITTEN")
		if strings.Join(answered.writes, "|") != "key:1" || answeredLook.state() != "busy" {
			t.Fatalf("writes %q, ended %s", answered.writes, answeredLook.state())
		}
		// Without text, a changed question is the answer working.
		plain := &scripted{looks: []dispatchLook{asking("claude", "Which?"), at("busy", "claude")}}
		_, err = quick().keys(ctx, plain, []string{"1"}, "", true, "")
		codeIs(t, err, "ok")
	})

	t.Run("[TC-PDAUTO-030] text waits out the CLI's redraw after the keys", func(t *testing.T) {
		// The question still shows right after the keys and is gone a moment later:
		// a look taken at once would type the text into whatever came next.
		slow := &dialog{asked: asking("claude", "Plan?"), redrawn: at("idle", "claude"), answered: at("busy", "claude"), redraw: 5 * time.Millisecond}
		_, err := quick().keys(ctx, slow, []string{"down", "down", "enter"}, "use echo instead", true, "claude")
		codeIs(t, err, "KEYS_TEXT_UNWRITTEN")
		if strings.Join(slow.writes, "|") != "key:down|key:down|key:enter" {
			t.Fatalf("writes %q", slow.writes)
		}
	})

	t.Run("[TC-PDAUTO-030] keys that reject a plan leave the text unwritten, though the hook still says waiting", func(t *testing.T) {
		// A rejected plan fires no hook: the record still says waiting with the plan.
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		ask := protocol.NewMuxAsk()
		ask.Kind, ask.Text = "plan", "Create hello.txt"
		if err := store.Write("n-plan", activity.HookRecord{Adapter: "claude", State: activity.StateWaiting, Event: "PermissionRequest", At: time.Now().Add(-time.Second).UnixMilli(), PID: 600, Ask: &ask}); err != nil {
			t.Fatal(err)
		}
		observer := activity.NewObserver(activity.Options{Snapshot: func() (activity.Table, bool) { return planTable{}, true }, Hooks: store})
		plan := &planDialog{observer: observer}
		d := quick()
		d.observer = observer
		seen, err := d.keys(ctx, plan, []string{"down", "down", "enter"}, "use echo instead", true, "claude")
		codeIs(t, err, "KEYS_TEXT_UNWRITTEN")
		if strings.Join(plan.writes, "|") != "key:down|key:down|key:enter" || seen.state() != "idle" || seen.activity.Ended == nil || *seen.activity.Ended != "interrupt" {
			t.Fatalf("writes %q, ended %+v", plan.writes, seen.activity)
		}
	})

	t.Run("[TC-PDAUTO-030] keys go only to the AI CLI named, while it waits, and say when nothing changed", func(t *testing.T) {
		for _, look := range []dispatchLook{at("idle", "claude"), at("busy", "claude"), at("shell", ""), at("program", ""), asking("codex", "Which?")} {
			session := &scripted{looks: []dispatchLook{look}}
			_, err := quick().keys(ctx, session, []string{"enter"}, "", true, "claude")
			codeIs(t, err, "NOT_WAITING")
			if len(session.writes) != 0 {
				t.Fatalf("%s: wrote %q", look.state(), session.writes)
			}
		}
		_, err := quick().keys(ctx, &scripted{looks: []dispatchLook{{}}}, []string{"enter"}, "", true, "")
		codeIs(t, err, "NOT_JUDGED")
		_, err = quick().keys(ctx, &scripted{looks: []dispatchLook{asking("claude", "x")}}, nil, "", true, "")
		codeIs(t, err, "KEYS_EMPTY")

		stuck := &scripted{looks: []dispatchLook{asking("claude", "Which?")}}
		short, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
		defer cancel()
		_, err = quick().keys(short, stuck, []string{"left"}, "", true, "")
		codeIs(t, err, "KEYS_NO_EFFECT")

		typed := &scripted{looks: []dispatchLook{asking("claude", "Which?")}, refuse: map[int]error{0: errors.New("SEND_INPUT_CHANGED")}}
		_, err = quick().keys(ctx, typed, []string{"1"}, "", true, "")
		codeIs(t, err, "SEND_INPUT_CHANGED")
	})
}

func TestDispatchInterrupt(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	t.Run("[TC-PDAUTO-031] a running or asking CLI gets its interrupt key and the answer waits for idle", func(t *testing.T) {
		for _, state := range []string{"busy", "waiting"} {
			session := &scripted{looks: []dispatchLook{at(state, "claude"), at(state, "claude"), at("idle", "claude")}}
			seen, err := quick().interrupt(ctx, session, "claude", false)
			codeIs(t, err, "ok")
			if strings.Join(session.writes, "|") != "key:escape" || seen.state() != "idle" {
				t.Fatalf("%s: writes %q, ended %s", state, session.writes, seen.state())
			}
		}
		// A profile may name another key.
		d := quick()
		d.profiles = append(d.profiles, activity.Profile{ID: "custom", Interrupt: "ctrl-c"})
		custom := &scripted{looks: []dispatchLook{at("busy", "custom"), at("idle", "custom")}}
		_, err := d.interrupt(ctx, custom, "", false)
		codeIs(t, err, "ok")
		if strings.Join(custom.writes, "|") != "key:ctrl-c" {
			t.Fatalf("writes %q", custom.writes)
		}
	})

	t.Run("[TC-PDAUTO-251] told to stop only a turn under way, it presses nothing on a question and says so", func(t *testing.T) {
		frame := func(busyOnly bool) protocol.AgentDispatch {
			command := protocol.NewAgentDispatch()
			command.Action, command.BusyOnly = "interrupt", busyOnly
			return command
		}
		question := &scripted{looks: []dispatchLook{asking("claude", "Do you want to proceed?")}}
		seen, err := quick().run(ctx, question, frame(true))
		codeIs(t, err, "NOT_READY")
		if len(question.writes) != 0 || seen.state() != "waiting" {
			t.Fatalf("writes %q, ended %s", question.writes, seen.state())
		}
		for state, command := range map[string]protocol.AgentDispatch{"busy": frame(true), "waiting": frame(false)} {
			session := &scripted{looks: []dispatchLook{at(state, "claude"), at("idle", "claude")}}
			_, err := quick().run(ctx, session, command)
			codeIs(t, err, "ok")
			if strings.Join(session.writes, "|") != "key:escape" {
				t.Fatalf("%s: writes %q", state, session.writes)
			}
		}
		idle := &scripted{looks: []dispatchLook{at("idle", "claude")}}
		_, err = quick().run(ctx, idle, frame(true))
		codeIs(t, err, "ok")
		if len(idle.writes) != 0 {
			t.Fatalf("an idle CLI got %q", idle.writes)
		}
	})

	t.Run("[TC-PDAUTO-031] an idle CLI gets nothing, another program is refused, a turn that will not stop says so", func(t *testing.T) {
		idle := &scripted{looks: []dispatchLook{at("idle", "claude")}}
		_, err := quick().interrupt(ctx, idle, "claude", false)
		codeIs(t, err, "ok")
		if len(idle.writes) != 0 {
			t.Fatalf("an idle CLI got %q", idle.writes)
		}
		for _, look := range []dispatchLook{at("shell", ""), at("program", ""), at("busy", "codex")} {
			session := &scripted{looks: []dispatchLook{look}}
			_, err := quick().interrupt(ctx, session, "claude", false)
			codeIs(t, err, "NOT_AI_CLI")
			if len(session.writes) != 0 {
				t.Fatalf("wrote %q", session.writes)
			}
		}
		stuck := &scripted{looks: []dispatchLook{at("busy", "claude")}}
		short, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
		defer cancel()
		_, err = quick().interrupt(short, stuck, "", false)
		codeIs(t, err, "INTERRUPT_NO_EFFECT")
	})
}

func TestDispatchStart(t *testing.T) {
	ctx := context.Background()

	t.Run("[TC-PDAUTO-007] start types the CLI's command line into an empty shell and waits for its prompt", func(t *testing.T) {
		session := &scripted{looks: []dispatchLook{at("shell", ""), at("shell", ""), at("busy", "claude"), at("idle", "claude")}}
		seen, err := quick().start(ctx, session, "claude", "opus", "high", "bypass", "~/pdmux-lab/tasklist", startConsent{})
		codeIs(t, err, "ok")
		want := "cd -- ~/pdmux-lab/tasklist && claude --model opus --effort high --dangerously-skip-permissions|\r"
		if strings.Join(session.writes, "|") != want || seen.state() != "idle" {
			t.Fatalf("writes %q, ended %s", session.writes, seen.state())
		}
	})

	t.Run("[TC-PDAUTO-007] start reports a CLI that asks first, fails to start, or is already there", func(t *testing.T) {
		asks := &scripted{looks: []dispatchLook{at("shell", ""), at("waiting", "codex")}}
		_, err := quick().start(ctx, asks, "codex", "", "", "default", "", startConsent{})
		codeIs(t, err, "START_WAITING")

		// Codex 0.175.0 drew its prompt, then a question about hooks covered it.
		covered := &scripted{looks: []dispatchLook{at("shell", ""), at("shell", ""), at("idle", "codex"), at("waiting", "codex")}}
		_, err = quick().start(ctx, covered, "codex", "", "", "default", "", startConsent{})
		codeIs(t, err, "START_WAITING")

		missing := &scripted{looks: []dispatchLook{at("shell", "")}}
		_, err = quick().start(ctx, missing, "opencode", "", "", "default", "", startConsent{})
		codeIs(t, err, "START_FAILED")

		running := &scripted{looks: []dispatchLook{at("idle", "claude")}}
		_, err = quick().start(ctx, running, "claude", "", "", "default", "", startConsent{})
		codeIs(t, err, "ALREADY_RUNNING")
		busy := &scripted{looks: []dispatchLook{at("program", "")}}
		_, err = quick().start(ctx, busy, "claude", "", "", "default", "", startConsent{})
		codeIs(t, err, "NOT_SHELL")
		for _, session := range []*scripted{running, busy} {
			if len(session.writes) != 0 {
				t.Fatalf("wrote %q", session.writes)
			}
		}

		known := quick()
		known.profiles = append(known.profiles, activity.Profile{ID: "known", Names: []string{"known"}})
		_, err = known.start(ctx, &scripted{looks: []dispatchLook{at("shell", "")}}, "known", "", "", "default", "", startConsent{})
		codeIs(t, err, "PROGRAM_NOT_STARTABLE")
		_, err = quick().start(ctx, &scripted{looks: []dispatchLook{at("shell", "")}}, "claude", "opus;id", "", "default", "", startConsent{})
		codeIs(t, err, "LAUNCH_VALUE_INVALID")
	})

	t.Run("[TC-PDAUTO-038] rows a declined question left above the shell prompt do not make the started CLI a question", func(t *testing.T) {
		// Measured with Claude Code 2.1.346 on tmux: started right after a declined
		// folder-trust question, it answered START_WAITING at its empty prompt.
		old := []string{" ❯ No, exit", "   Yes, I trust this folder", " enter to confirm · esc to cancel", "Claude Code didn't start because this folder isn't trusted.", "podo@host:~/elsewhere$"}
		session := newInlineShell(old, "❯ ")
		seen, err := quickObserved(session.observer).start(ctx, session, "claude", "haiku", "", "plan", "~/proj", startConsent{})
		codeIs(t, err, "ok")
		if seen.state() != "idle" || seen.activity.Source != "screen" {
			t.Fatalf("ended %+v", seen.activity)
		}

		asks := newInlineShell(old, " Do you want to proceed?", " ❯ 1. Yes", " enter to confirm · esc to cancel")
		_, err = quickObserved(asks.observer).start(ctx, asks, "claude", "haiku", "", "plan", "~/proj", startConsent{})
		codeIs(t, err, "START_WAITING")
	})
}

func quickObserved(observer *activity.Observer) dispatcher {
	d := quick()
	d.observer = observer
	return d
}

// procTable is a process table a test writes by hand.
type procTable []activity.Proc

func (t procTable) Proc(pid int) (activity.Proc, bool) {
	for _, proc := range t {
		if proc.PID == pid {
			return proc, true
		}
	}
	return activity.Proc{}, false
}

func (t procTable) Members(pgid int) []activity.Proc {
	var members []activity.Proc
	for _, proc := range t {
		if proc.PGID == pgid {
			members = append(members, proc)
		}
	}
	return members
}

func (procTable) Argv(int) []string { return nil }

// inlineShell is a shell whose screen keeps old rows, and a CLI started from it
// that draws below the command line the way Claude Code does, judged by a real
// observer.
type inlineShell struct {
	observer *activity.Observer
	old, cli []string
	mu       sync.Mutex
	typed    string
	entered  bool
	writes   []string
}

func newInlineShell(old []string, cli ...string) *inlineShell {
	s := &inlineShell{old: old, cli: cli}
	s.observer = activity.NewObserver(activity.Options{Snapshot: func() (activity.Table, bool) {
		s.mu.Lock()
		defer s.mu.Unlock()
		shell := activity.Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 100, Comm: "bash"}
		if !s.entered {
			return procTable{shell}, true
		}
		shell.TPGID = 600
		return procTable{shell, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}}, true
	}})
	return s
}

func (s *inlineShell) look(context.Context) (dispatchLook, error) {
	s.mu.Lock()
	lines := append([]string(nil), s.old...)
	prompt := len(lines) - 1
	lines[prompt] += " " + s.typed
	if s.entered {
		// The command line wraps at 40 columns; the CLI draws under it.
		row := lines[prompt]
		lines = lines[:prompt]
		for len(row) > 40 {
			lines, row = append(lines, row[:40]), row[40:]
		}
		lines = append(append(lines, row), s.cli...)
	}
	s.mu.Unlock()
	screen := activity.Screen{Lines: lines, CursorX: 2, CursorY: len(lines) - 1}
	judged := s.observer.Begin().Observe(activity.Target{Key: "t-inline", ShellPID: 100, Screen: func() (activity.Screen, bool) { return screen, true }})
	return dispatchLook{activity: judged, screen: screen, pgid: 100, key: "t-inline"}, nil
}

func (s *inlineShell) press(ctx context.Context, seen dispatchLook, key string) error {
	return s.write(ctx, seen, "key:"+key, false, false)
}

func (s *inlineShell) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writes = append(s.writes, text)
	if text == "\r" {
		s.entered = true
	} else {
		s.typed = text
	}
	return nil
}

func TestDispatchResult(t *testing.T) {
	t.Run("[TC-PDAUTO-015] a session in an older engine answers SESSION_ENGINE_UPDATE_REQUIRED", func(t *testing.T) {
		command := protocol.AgentDispatch{CommandID: "6a1f1a1e-0f3c-4b0e-9f6e-3d2a1b0c9d8e", Action: "send"}
		result := dispatchResult(command, dispatchLook{}, errors.New("INVALID_SESSION_ACTION"))
		if result.Code != "SESSION_ENGINE_UPDATE_REQUIRED" || result.Message == "" || result.Lines == nil {
			t.Fatalf("result %+v", result)
		}
		if got := dispatchResult(command, dispatchLook{}, errors.New("dial unix /tmp/x.sock: connect: refused")); got.Code != "DISPATCH_FAILED" {
			t.Fatalf("an error sentence became a code: %+v", got)
		}
		screen := dispatchResult(protocol.AgentDispatch{Action: "screen"}, dispatchLook{screen: activity.Screen{Lines: []string{"a", strings.Repeat("é", 2000)}}}, nil)
		if screen.Code != "ok" || len(screen.Lines) != 2 || len(screen.Lines[1]) > 2048 {
			t.Fatalf("screen %d rows, %d bytes", len(screen.Lines), len(screen.Lines[1]))
		}
	})
}
