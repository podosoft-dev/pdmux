package activity

import (
	"slices"
	"testing"
)

func TestRecordedScreens353(t *testing.T) {
	claude := profileNamed(t, "claude")

	t.Run("[TC-PDAUTO-456] each screen recorded from Claude Code 2.1.353 reads as the state it was recorded in", func(t *testing.T) {
		const haiku, opus = "Haiku 5.5", "Opus 5.5"
		for _, c := range []struct{ screen, state, mode, model string }{
			{"idle", StateIdle, "default", haiku},
			{"idle-50", StateIdle, "default", haiku},
			{"idle-opus", StateIdle, "default", opus},
			{"idle-auto", StateIdle, "auto", opus},
			{"idle-fullscreen", StateIdle, "default", haiku},
			{"done", StateIdle, "default", haiku},
			{"idle-shell-50", StateIdle, "default", ""},
			{"idle-agent", StateIdle, "default", ""},
			{"plan-declined", StateIdle, "", ""},
			{"draft", StateDraft, "default", haiku},
			{"draft-wrapped-50", StateDraft, "default", haiku},
			{"draft-pasted", StateDraft, "default", haiku},
			{"draft-pasted-folded", StateDraft, "", haiku},
			{"busy", StateBusy, "default", haiku},
			{"busy-tool", StateBusy, "default", haiku},
			{"busy-tool-50", StateBusy, "default", haiku},
			// A working session cuts its hint and never wraps it, so `esc to` at a row's end is a question's.
			{"busy-30", StateBusy, "auto", ""},
			{"busy-agent", StateBusy, "default", ""},
			{"ask-bash", StateWaiting, "", haiku},
			{"ask-bash-50", StateWaiting, "", haiku},
			{"ask-write", StateWaiting, "", "Haiku 5.5"},
			{"ask-edit", StateWaiting, "", ""},
			{"ask-edit-30", StateWaiting, "", ""},
			{"ask-fetch", StateWaiting, "", "Haiku 5.5"},
			{"ask-mcp", StateWaiting, "", "Haiku 5.5"},
			{"ask-question", StateWaiting, "", ""},
			{"ask-question-50", StateWaiting, "", ""},
			{"ask-questions", StateWaiting, "", ""},
			{"ask-questions-30", StateWaiting, "", ""},
			{"ask-questions-submit", StateWaiting, "", ""},
			{"ask-questions-typed", StateWaiting, "default", ""},
			{"ask-plan", StateWaiting, "", ""},
			{"ask-plan-50", StateWaiting, "", ""},
			{"folder-trust", StateWaiting, "", ""},
			{"bypass-warning", StateWaiting, "", ""},
			// The list `--resume` opens with has no rule: not recognised, so not idle.
			{"resume", "", "", ""},
		} {
			got := ReadScreen(claude, loadScreen(t, "cl353-"+c.screen))
			if got.State != c.state || got.PermissionMode != c.mode || got.Model != c.model {
				t.Errorf("%s: state %q mode %q model %q, want %q %q %q", c.screen, got.State, got.PermissionMode, got.Model, c.state, c.mode, c.model)
			}
		}
	})

	t.Run("[TC-PDAUTO-456] a question whose last hint wraps waits, under the prompt it answers too", func(t *testing.T) {
		for _, name := range []string{"cl353-ask-plan-50", "cl353-ask-questions-30"} {
			open := loadScreen(t, name)
			echoed := Screen{Lines: append([]string{"\u276f a prompt"}, open.Lines...), CursorX: open.CursorX, CursorY: open.CursorY + 1}
			if got := ReadScreen(claude, echoed); got.State != StateWaiting {
				t.Errorf("%s: read %q", name, got.State)
			}
		}
		// Nor does a screen that ends in other words.
		for _, line := range []string{"  Press esc to go on", "  ⏸ manual mode on · esc to interrupt", "  the key is called esc", "  ⏵⏵ bypass permissions on · esc to …"} {
			if got := ReadScreen(claude, Screen{Lines: []string{line, "  cancelled"}, CursorY: 5}); got.State == StateWaiting {
				t.Errorf("%q reads as a question", line)
			}
		}
	})

	t.Run("[TC-PDAUTO-456] an answer's row that ends in the words of that hint is not a question", func(t *testing.T) {
		for name, state := range map[string]string{"idle": StateIdle, "done": StateIdle, "draft": StateDraft, "busy": StateBusy, "busy-30": StateBusy} {
			recorded := loadScreen(t, "cl353-"+name)
			if got := ReadScreen(claude, recorded); got.State != state {
				t.Fatalf("%s: read %q", name, got.State)
			}
			for _, rows := range [][]string{{"  esc"}, {"esc"}, {"  Ctrl+C · esc"}, {"● Keys: enter · esc to"}, {"  Keys: enter · esc to", "  cancel"}} {
				answered := Screen{Lines: slices.Insert(slices.Clone(recorded.Lines), 3, rows...), CursorX: recorded.CursorX, CursorY: recorded.CursorY + len(rows)}
				if got := ReadScreen(claude, answered); got.State != state {
					t.Errorf("%s with an answer's rows %q: read %q", name, rows, got.State)
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-456] the bypass warning of 2.1.353 is the one the profile knows, wide and narrow", func(t *testing.T) {
		for _, name := range []string{"cl353-bypass-warning", "cl353-bypass-warning-50"} {
			if match, ok := claude.BypassWarning.Match(loadScreen(t, name).Lines); !ok || match != (DialogMatch{Selected: 0, Accept: 1}) {
				t.Errorf("%s: %+v %v", name, match, ok)
			}
		}
		for _, name := range []string{"cl353-ask-bash", "cl353-ask-plan", "cl353-folder-trust"} {
			if _, ok := claude.BypassWarning.Match(loadScreen(t, name).Lines); ok {
				t.Errorf("%s was read as the bypass warning", name)
			}
		}
	})
}
