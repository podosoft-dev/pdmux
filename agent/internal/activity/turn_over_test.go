package activity

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestTurnStaysOver: a turn whose end no hook reported, found over by other evidence, while its
// hook still says busy.
func TestTurnStaysOver(t *testing.T) {
	rule := strings.Repeat("─", 50)
	box := func(above, text string) Screen {
		return Screen{Lines: []string{above, "", rule, "❯ " + text, rule, "  ⏵⏵ bypass permissions on · 1 shell · ↓ to man…"}, CursorX: 2 + len(text), CursorY: 3}
	}
	const answer, notice = "  an answer so far", "  ⎿  Interrupted · What should Claude do instead?"
	if ReadScreen(profileNamed(t, "claude"), box(answer, "")).State != StateIdle || ReadScreen(profileNamed(t, "claude"), box(answer, "a")).State != StateDraft {
		t.Fatal("the screens read something else: this tests nothing")
	}
	type look struct {
		what     string
		after    time.Duration
		screen   Screen
		revision string
		// hook is a new event of the CLI, "" when it says nothing.
		hook                 string
		state, source, ended string
	}
	ended := func(how *string) string {
		if how == nil {
			return ""
		}
		return *how
	}
	run := func(t *testing.T, looks []look) {
		t.Helper()
		clock := time.Unix(1_784_000_000, 0)
		table := fakeTable{procs: []Proc{{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}, {PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}}}
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		observer := observerAt(t, table, &clock, store)
		for _, l := range looks {
			clock = clock.Add(l.after)
			if l.hook != "" {
				if err := store.Write("n-o", HookRecord{Adapter: "claude", State: StateBusy, Event: l.hook, PID: 600, At: clock.UnixMilli()}); err != nil {
					t.Fatal(err)
				}
			}
			got := observer.Begin().Observe(Target{Key: "n-o", ShellPID: 100, Revision: l.revision, Screen: func() (Screen, bool) { return l.screen, true }})
			if got == nil || got.State != l.state || got.Source != l.source || ended(got.Ended) != l.ended {
				t.Fatalf("%s: reads %+v ended %q, want %s by %s ended %q", l.what, got, ended(got.Ended), l.state, l.source, l.ended)
			}
		}
	}
	quiet := []look{
		{"the turn", 0, box(answer, ""), "1", "PreToolUse", StateBusy, SourceHook, ""},
		{"90 quiet seconds later", quietTurnEnd, box(answer, ""), "1", "", StateIdle, SourceQuiet, EndedInterrupt},
	}

	t.Run("[TC-PDAUTO-595] a turn that 90 quiet seconds ended stays over when the screen changes: a letter typed and deleted, another size, a look of a dispatch", func(t *testing.T) {
		run(t, append(quiet,
			look{"a redraw", 5 * time.Second, box(answer, ""), "2", "", StateIdle, SourceQuiet, EndedInterrupt},
			look{"a dispatch's look, which has no revision", time.Second, box(answer, ""), "", "", StateIdle, SourceQuiet, EndedInterrupt},
			look{"the next beat", 4 * time.Second, box(answer, ""), "2", "", StateIdle, SourceQuiet, EndedInterrupt},
			look{"a letter", 5 * time.Second, box(answer, "a"), "3", "", StateDraft, SourceScreen, ""},
			look{"deleted", 5 * time.Second, box(answer, ""), "4", "", StateIdle, SourceQuiet, EndedInterrupt},
			look{"two minutes later", 2 * time.Minute, box(answer, ""), "5", "", StateIdle, SourceQuiet, EndedInterrupt},
		))
	})

	t.Run("[TC-PDAUTO-595] a turn that the CLI's notice ended stays over once the notice scrolled away", func(t *testing.T) {
		run(t, []look{
			{"the turn", 0, box(answer, ""), "1", "PreToolUse", StateBusy, SourceHook, ""},
			{"the notice", 5 * time.Second, box(notice, ""), "2", "", StateIdle, SourceScreen, EndedInterrupt},
			{"something below it", 5 * time.Second, box("  Set model to opus", ""), "3", "", StateIdle, SourceScreen, EndedInterrupt},
			{"two minutes later", 2 * time.Minute, box("  Set model to opus", ""), "3", "", StateIdle, SourceScreen, EndedInterrupt},
		})
	})

	t.Run("[TC-PDAUTO-595] the last turn's notice, still on the screen as the hook reports the next prompt, does not end that one", func(t *testing.T) {
		run(t, []look{
			{"the turn", 0, box(answer, ""), "1", "PreToolUse", StateBusy, SourceHook, ""},
			{"the notice", 5 * time.Second, box(notice, ""), "2", "", StateIdle, SourceScreen, EndedInterrupt},
			{"the next prompt, not drawn yet", 5 * time.Second, box(notice, ""), "2", "UserPromptSubmit", StateBusy, SourceHook, ""},
			{"its turn, with no mark of work", 5 * time.Second, box(answer, ""), "3", "", StateBusy, SourceHook, ""},
			{"its own notice", 5 * time.Second, box(notice, ""), "4", "", StateIdle, SourceScreen, EndedInterrupt},
		})
		// A person who stops that one between two looks leaves the notice there all along.
		run(t, []look{
			{"the notice", 0, box(notice, ""), "1", "PreToolUse", StateIdle, SourceScreen, EndedInterrupt},
			{"the next prompt, not drawn yet", 5 * time.Second, box(notice, ""), "1", "UserPromptSubmit", StateBusy, SourceHook, ""},
			{"the notice five seconds on", 5 * time.Second, box(notice, ""), "2", "", StateIdle, SourceScreen, EndedInterrupt},
		})
		// Nobody looked since the notice came: it may be either turn's, so its end is not kept.
		run(t, []look{
			{"the turn", 0, box(answer, ""), "1", "PreToolUse", StateBusy, SourceHook, ""},
			{"the next prompt under a notice nobody saw before", 5 * time.Second, box(notice, ""), "2", "UserPromptSubmit", StateIdle, SourceScreen, EndedInterrupt},
			{"its turn, with no mark of work", time.Second, box(answer, ""), "3", "", StateBusy, SourceHook, ""},
		})
	})

	t.Run("[TC-PDAUTO-595] the hook's next word, or work on the screen, takes the end back", func(t *testing.T) {
		run(t, append(quiet,
			look{"the next tool", 5 * time.Second, box(answer, ""), "2", "PostToolUse", StateBusy, SourceHook, ""},
			look{"after it", 5 * time.Second, box(answer, ""), "3", "", StateBusy, SourceHook, ""},
		))
		work := box("✶ Pollinating… (2s · ↓ 198 tokens)", "")
		run(t, append(quiet,
			look{"work on the screen", 5 * time.Second, work, "2", "", StateBusy, SourceScreen, ""},
			look{"the mark gone again", 5 * time.Second, box(answer, ""), "3", "", StateBusy, SourceHook, ""},
		))
	})
}
