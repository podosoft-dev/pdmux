package activity

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestDraftUnderTurn: a person types the next prompt while a turn runs, in a pane that
// shows no mark of work.
func TestDraftUnderTurn(t *testing.T) {
	start := time.Unix(1_784_000_000, 0)
	// pane is a pane whose screen and hook a spec sets, looked at as the heartbeat does.
	type pane struct {
		clock    *time.Time
		screen   Screen
		revision string
		observer *Observer
		hook     func(record HookRecord)
		reads    func(when, state, source string)
	}
	rule := strings.Repeat("─", 50)
	box := func(above, mark, text string) Screen {
		return Screen{Lines: []string{above, rule, mark + " " + text, rule, "  ⏵⏵ bypass permissions on · 1 shell · ↓ to man…"}, CursorX: 2 + len(text), CursorY: 2}
	}
	open := func(t *testing.T, cli string) *pane {
		t.Helper()
		clock := start
		table := fakeTable{procs: []Proc{{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: cli}}}
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		p := &pane{clock: &clock, revision: "1", observer: observerAt(t, table, &clock, store)}
		p.hook = func(record HookRecord) {
			t.Helper()
			record.Adapter, record.PID, record.At = cli, 600, clock.UnixMilli()
			if err := store.Write("n-d", record); err != nil {
				t.Fatal(err)
			}
		}
		p.reads = func(when, state, source string) {
			t.Helper()
			got := p.observer.Begin().Observe(Target{Key: "n-d", ShellPID: 100, Revision: p.revision, Screen: func() (Screen, bool) { return p.screen, true }})
			if got == nil || got.State != state || got.Source != source {
				t.Fatalf("%s: reads %+v, want %s by %s", when, got, state, source)
			}
			if state != StateIdle && got.Ended != nil {
				t.Fatalf("%s: ended %q", when, *got.Ended)
			}
		}
		return p
	}

	for cli, mark := range map[string]string{"claude": "❯", "codex": "›"} {
		t.Run("[TC-PDAUTO-572] a turn of "+cli+" that runs stays busy while a person types, and the draft shows once it ended", func(t *testing.T) {
			p := open(t, cli)
			empty, typed := box("  an answer so far", mark, ""), box("  an answer so far", mark, "and then")
			if ReadScreen(profileNamed(t, cli), typed).State != StateDraft {
				t.Fatal("the screen alone is no draft: this tests nothing")
			}
			p.screen = empty
			p.hook(HookRecord{State: StateBusy, Event: "UserPromptSubmit"})
			p.reads("an empty box", StateBusy, SourceHook)
			p.screen, p.revision = typed, "2"
			p.reads("a half-typed prompt", StateBusy, SourceHook)
			*p.clock = p.clock.Add(time.Minute)
			p.hook(HookRecord{State: StateBusy, Event: "PostToolUse"})
			p.reads("a tool later", StateBusy, SourceHook)
			p.hook(HookRecord{State: StateIdle, Event: "Stop", Ended: EndedStop})
			p.reads("after the Stop", StateDraft, SourceScreen)
		})
	}

	t.Run("[TC-PDAUTO-572] what ends a turn under an empty box ends it under a draft, and it stays ended while the person types on", func(t *testing.T) {
		const notice = "  ⎿  Interrupted · What should Claude do instead?"
		typed := func(text string) Screen { return box("  an answer so far", "❯", text) }
		busy := HookRecord{State: StateBusy, Event: "PreToolUse"}
		for name, end := range map[string]func(p *pane){
			"the CLI's notice": func(p *pane) { p.screen, p.revision = box(notice, "❯", "a"), "2" },
			"an interrupt of the agent's own": func(p *pane) {
				*p.clock = p.clock.Add(time.Second)
				p.observer.NoteInterrupt("n-d")
			},
			"90 quiet seconds": func(p *pane) { *p.clock = p.clock.Add(quietTurnEnd + time.Second) },
		} {
			p := open(t, "claude")
			p.screen = typed("a")
			p.hook(busy)
			p.reads(name+": before it", StateBusy, SourceHook)
			end(p)
			p.reads(name, StateDraft, SourceScreen)
			// The next letters scroll the notice away and redraw the screen; the hook says
			// nothing new.
			*p.clock = p.clock.Add(5 * time.Second)
			p.screen, p.revision = typed("and then"), "3"
			p.reads(name+": typing on", StateDraft, SourceScreen)
			*p.clock = p.clock.Add(5 * time.Second)
			p.hook(busy)
			p.reads(name+": the next turn", StateBusy, SourceHook)
		}
		// The screen that shows work again takes the end back: the turn was only quiet.
		p := open(t, "claude")
		p.screen = typed("a")
		p.hook(busy)
		p.reads("before the quiet", StateBusy, SourceHook)
		*p.clock = p.clock.Add(quietTurnEnd + time.Second)
		p.reads("quiet", StateDraft, SourceScreen)
		p.screen, p.revision = Screen{Lines: []string{"✶ Pollinating… (2s · ↓ 198 tokens)", rule, "❯ a", rule}, CursorX: 3, CursorY: 2}, "2"
		p.reads("work on the screen", StateBusy, SourceScreen)
		p.screen, p.revision = typed("ab"), "3"
		p.reads("the mark gone again", StateBusy, SourceHook)
	})

	t.Run("[TC-PDAUTO-572] a draft is no open question, and a CLI whose hooks miss a turn's end is read off the screen", func(t *testing.T) {
		// The dialog takes the box's place, so a box with text in it says the question is
		// gone: a session shown as waiting would be given an answer's keys.
		p := open(t, "claude")
		p.screen = box("  an answer so far", "❯", "and then")
		p.hook(HookRecord{State: StateWaiting, Event: "PermissionRequest"})
		p.reads("a question the hook still has open", StateDraft, SourceScreen)

		p = open(t, "opencode")
		p.screen = Screen{Lines: []string{"", "  ┃  and then", "  ┃"}, CursorX: 13, CursorY: 1}
		if ReadScreen(profileNamed(t, "opencode"), p.screen).State != StateDraft {
			t.Fatal("the screen alone is no draft: this tests nothing")
		}
		p.hook(HookRecord{State: StateBusy, Event: "session.status"})
		p.reads("another CLI", StateDraft, SourceScreen)
	})
}
