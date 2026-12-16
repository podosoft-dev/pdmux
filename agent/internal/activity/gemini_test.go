package activity

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The screens named gm-* were recorded from Gemini CLI 0.74.0 (2026-12-16) with
// a model server of our own behind it; the last part of a name is its width.

var geminiWidths = []int{120, 80, 40}

func geminiScreen(t *testing.T, name string) ScreenVerdict {
	t.Helper()
	return ReadScreen(profileNamed(t, "gemini"), loadScreen(t, name))
}

func wantStates(t *testing.T, state string, names ...string) {
	t.Helper()
	for _, name := range names {
		if got := geminiScreen(t, name).State; got != state {
			t.Errorf("%s: read %q, want %q", name, got, state)
		}
	}
}

func TestGeminiScreens(t *testing.T) {
	t.Run("[TC-PDAGENT-461] an empty input box is idle, and a turn under way is busy to its end", func(t *testing.T) {
		wantStates(t, StateIdle,
			"gm-idle-120", "gm-done-120", "gm-interrupted-120", "gm-vim-insert-100", "gm-vim-normal-100",
			"gm-mode-auto-edit-120", "gm-mode-plan-120", "gm-mode-yolo-120")
		wantStates(t, StateBusy,
			"gm-busy-120", "gm-busy-tool-120", "gm-busy-typed-120",
			// The status line is cut before `(esc to cancel`.
			"gm-busy-long-120", "gm-busy-long-80", "gm-busy-long-40",
			// The hint is drawn over its spinner.
			"gm-busy-hint-120", "gm-busy-hint-80", "gm-busy-retry-80",
			// No status line at all: the input box alone would read idle.
			"gm-busy-quiet-120", "gm-busy-focused-120", "gm-busy-queued-100")
		// The short view (Tab twice), which the CLI keeps for its next start.
		wantStates(t, StateIdle, "gm-short-idle-80", "gm-short-idle-40")
		wantStates(t, StateBusy, "gm-short-busy-80", "gm-short-busy-40", "gm-short-long-120", "gm-short-focused-80", "gm-short-focused-40")
		wantStates(t, StateWaiting, "gm-short-ask-80", "gm-short-ask-40")
	})

	t.Run("[TC-PDAGENT-462] a question about a command, a file, a choice or a plan is waiting, and the turn it goes on with is busy", func(t *testing.T) {
		wantStates(t, StateWaiting, "gm-ask-shell-120", "gm-ask-edit-120", "gm-ask-user-120", "gm-ask-plan-100",
			// The input box stays on screen under the question with `ui.collapseDrawerDuringApproval` off.
			"gm-ask-shown-120", "gm-ask-shown-40",
			// A question to answer in words has no numbered choices.
			"gm-ask-text-80", "gm-ask-text-shown-80",
			// The model's quota is used up: try again or stop.
			"gm-ask-quota-120", "gm-ask-quota-80", "gm-ask-quota-40")
		wantStates(t, StateBusy, "gm-busy-tool-120")
		// Another row of the question than the first is selected.
		moved := loadScreen(t, "gm-ask-shown-120")
		for i, line := range moved.Lines {
			line = strings.Replace(line, "│ ● 1. Allow once", "│   1. Allow once", 1)
			moved.Lines[i] = strings.Replace(line, "│   3. No, suggest", "│ ● 3. No, suggest", 1)
		}
		if got := ReadScreen(profileNamed(t, "gemini"), moved).State; got != StateWaiting {
			t.Errorf("with its last row selected the question reads %q", got)
		}
	})

	t.Run("[TC-PDAGENT-463] the first start's folder trust, sign-in and key screens, and a dialog, are never idle", func(t *testing.T) {
		for _, width := range geminiWidths {
			wantStates(t, StateWaiting, fmt.Sprintf("gm-first-trust-%d", width))
		}
		wantStates(t, StateWaiting, "gm-first-auth-120", "gm-first-auth-40", "gm-first-key-120", "gm-first-key-40", "gm-dialog-model-120", "gm-first-restart-80")
		// The answered trust dialog stays above the CLI that started again.
		wantStates(t, StateIdle, "gm-idle-trusted-80")
		wantStates(t, StateDraft, "gm-draft-trusted-80")
	})

	t.Run("[TC-PDAGENT-464] a person's text in the input box is a draft, and the placeholder is not", func(t *testing.T) {
		for _, name := range []string{"gm-draft", "gm-draft-wrapped", "gm-draft-lines", "gm-draft-big", "gm-draft-quit"} {
			for _, width := range []int{120, 40} {
				screen := fmt.Sprintf("%s-%d", name, width)
				if got := geminiScreen(t, screen); got.State != StateDraft || !got.Drafted {
					t.Errorf("%s: %+v, want a draft", screen, got)
				}
			}
		}
		for _, name := range []string{"gm-idle-120", "gm-busy-120", "gm-busy-queued-100"} {
			if got := geminiScreen(t, name); got.Drafted || !got.Boxed {
				t.Errorf("%s: %+v, want an empty input box", name, got)
			}
		}
		if got := geminiScreen(t, "gm-busy-typed-120"); got.State != StateBusy || !got.Drafted {
			t.Errorf("typing during a turn: %+v, want busy with a draft", got)
		}
		// Shell mode runs what is sent as a command: nothing may go in.
		wantStates(t, StateDraft, "gm-shell-mode-120", "gm-shell-mode-40", "gm-shell-typed-80")
	})

	t.Run("[TC-PDAGENT-466] a conversation that quotes the CLI's own rows is read by the rows that are its own", func(t *testing.T) {
		gemini := profileNamed(t, "gemini")
		for _, width := range geminiWidths {
			// A command, an answer and a prompt, each of which quotes a question, the
			// status row, the input row and the first start.
			name := fmt.Sprintf("gm-quote-%d", width)
			quoting := loadScreen(t, name)
			if got := ReadScreen(gemini, quoting); got.State != StateIdle {
				t.Errorf("%s: read %q, want idle", name, got.State)
			}
			// The same conversation above a running turn and above a question.
			above := []string{}
			for _, line := range quoting.Lines {
				if strings.HasSuffix(line, "? for shortcuts") || strings.HasPrefix(line, "────") {
					break
				}
				above = append(above, line)
			}
			for recorded, state := range map[string]string{"gm-busy-long": StateBusy, "gm-busy-quiet": StateBusy, "gm-ask-shell": StateWaiting, "gm-ask-user": StateWaiting, "gm-first-trust": StateWaiting} {
				screen := loadScreen(t, fmt.Sprintf("%s-%d", recorded, width))
				screen.Lines = append(append([]string{}, above...), screen.Lines...)
				screen.CursorY += len(above)
				if got := ReadScreen(gemini, screen).State; got != state {
					t.Errorf("%s under a conversation that quotes it: read %q, want %q", recorded, got, state)
				}
			}
		}
		for _, row := range []string{
			"✦  >   Type your message or @path/to/file",
			"   >   Type your message or @path/to/file",
			" > Type your message or @path/to/file",
			"   2  >   Type your message or @path/to/file",
			"│  >   Type your message or @path/to/file                                  │",
			"✦  ⠼ Thinking... (esc to cancel, 5s)",
			"   ⠼ Thinking... (esc to cancel, 5s)",
			"│  ⠼ Thinking... (esc to cancel, 5s)                                       │",
			"│  ! Shell awaiting input (Tab to focus)                                   │",
			"  ! Shell awaiting input (Tab to focus)",
			"│ Press (Shift+Tab to unfocus)                                             │",
			"  3. No, suggest changes (esc)",
			" > ● 1. Allow once",
			"  ● 1. Trust folder (work)",
			"│ │   3. No, suggest changes (esc)                                     │ │",
			"  Enter to select · ↑/↓ to navigate · Esc to cancel",
			"  ? for shortcuts many ways in which the (esc to cancel, 1s)",
			"✦ ? for shortcuts many ways in which the (esc to cancel, 1s)",
			"│ ? for shortcuts many ways in which the (esc to cancel, 1s)               │",
		} {
			if got := ReadScreen(gemini, Screen{Lines: []string{row}, CursorY: 5}); got.State != "" {
				t.Errorf("%q: read %q, want nothing", row, got.State)
			}
		}
	})

	t.Run("[TC-PDAGENT-467] a screen reads the same at 120, 80 and 40 columns", func(t *testing.T) {
		for name, state := range map[string]string{
			"gm-idle": StateIdle, "gm-busy": StateBusy, "gm-busy-long": StateBusy, "gm-busy-quiet": StateBusy, "gm-busy-focused": StateBusy,
			"gm-ask-shell": StateWaiting, "gm-ask-edit": StateWaiting, "gm-ask-user": StateWaiting, "gm-first-trust": StateWaiting,
			"gm-draft-lines": StateDraft,
		} {
			for _, width := range geminiWidths {
				wantStates(t, state, fmt.Sprintf("%s-%d", name, width))
			}
		}
		wantStates(t, StateIdle, "gm-done-40")
		wantStates(t, StateBusy, "gm-busy-tool-40", "gm-busy-typed-40")
		wantStates(t, StateWaiting, "gm-ask-plan-40")
	})

	t.Run("[TC-PDAGENT-461] the row under the conversation says which mode it is in, also where it did not take the one asked for", func(t *testing.T) {
		for name, mode := range map[string]string{
			"gm-idle-120": "default", "gm-idle-40": "default", "gm-mode-auto-edit-120": "acceptEdits", "gm-mode-plan-120": "plan", "gm-mode-yolo-120": "bypass",
			// Started with `--approval-mode yolo` in a folder that is not trusted.
			"gm-mode-untrusted-120": "default",
		} {
			if got := geminiScreen(t, name).PermissionMode; got != mode {
				t.Errorf("%s: mode %q, want %q", name, got, mode)
			}
		}
	})
}

// TestOtherProgramsReadAsBefore holds every recorded screen of the other programs to what it read
// before Gemini CLI had rules: testdata/readings.txt, a line for each screen.
func TestOtherProgramsReadAsBefore(t *testing.T) {
	t.Run("[TC-PDAGENT-468] the recorded screens of Claude Code, Codex and opencode read as they did", func(t *testing.T) {
		recorded, err := os.ReadFile(filepath.Join("testdata", "readings.txt"))
		if err != nil {
			t.Fatal(err)
		}
		seen := map[string]int{}
		for _, line := range strings.Split(strings.TrimSpace(string(recorded)), "\n") {
			name, want, _ := strings.Cut(line, " ")
			program := map[string]string{"cl": "claude", "cx": "codex", "oc": "opencode"}[name[:2]]
			got := ReadScreen(profileNamed(t, program), loadScreen(t, name))
			if reading := fmt.Sprintf("%q %v %v", got.State, got.Drafted, got.Boxed); reading != want {
				t.Errorf("%s: read %s, want %s", name, reading, want)
			}
			seen[program]++
		}
		for _, program := range []string{"claude", "codex", "opencode"} {
			if seen[program] == 0 {
				t.Errorf("no screen of %s", program)
			}
		}
	})
}
