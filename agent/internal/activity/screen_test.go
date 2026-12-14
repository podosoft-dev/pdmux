package activity

import (
	"bufio"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// loadScreen reads a recorded screen: a `# cursor X Y …` header, then the rows.
func loadScreen(t *testing.T, name string) Screen {
	t.Helper()
	file, err := os.Open(filepath.Join("testdata", "screens", name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 1<<20), 1<<20)
	var screen Screen
	first := true
	for scanner.Scan() {
		line := scanner.Text()
		if first {
			first = false
			fields := strings.Fields(line)
			if len(fields) < 4 || fields[1] != "cursor" {
				t.Fatalf("%s: no cursor header", name)
			}
			screen.CursorX, _ = strconv.Atoi(fields[2])
			screen.CursorY, _ = strconv.Atoi(fields[3])
			continue
		}
		screen.Lines = append(screen.Lines, line)
	}
	return screen
}

func profileNamed(t *testing.T, id string) Profile {
	t.Helper()
	for _, profile := range Builtin() {
		if profile.ID == id {
			return profile
		}
	}
	t.Fatalf("no profile %s", id)
	return Profile{}
}

func TestRecordedScreens(t *testing.T) {
	t.Run("[TC-PDAUTO-003] each recorded screen reads as the state it was recorded in", func(t *testing.T) {
		cases := []struct {
			profile, screen, state, model, effort string
		}{
			{"claude", "cl-start", StateWaiting, "", ""},
			{"claude", "cl-idle", StateIdle, "Opus 5.5", "xhigh"},
			{"claude", "cl-draft", StateDraft, "Opus 5.5", "xhigh"},
			{"claude", "cl-busy1", StateBusy, "Opus 5.5", "xhigh"},
			{"claude", "cl-busy-tool", StateBusy, "", ""},
			{"claude", "cl-narrow-busy", StateBusy, "", ""},
			{"claude", "cl-done", StateIdle, "Opus 5.5", "xhigh"},
			{"claude", "clw-waiting", StateWaiting, "Opus 5.5", "xhigh"},
			{"claude", "clw-cancelled", StateIdle, "Opus 5.5", "xhigh"},
			{"codex", "cx-trust", StateWaiting, "", ""},
			{"codex", "cx-idle", StateIdle, "GPT-6.2-Sol", "xhigh"},
			// Codex 0.174 with no effort configured says `default`: the model is
			// still read, and an effort nobody chose is not reported.
			{"codex", "cx-idle-default", StateIdle, "GPT-6.2-Sol", ""},
			{"codex", "cx-draft", StateDraft, "GPT-6.2-Sol", "xhigh"},
			{"codex", "cx-busy1", StateBusy, "GPT-6.2-Sol", "xhigh"},
			{"codex", "cx-waiting", StateWaiting, "", ""},
			// Its first choice is drawn with the prompt's own `› `.
			{"codex", "cx-hooks-trust", StateWaiting, "", ""},
			{"codex", "cx-done", StateIdle, "GPT-6.2-Sol", "xhigh"},
			{"opencode", "oc-idle", StateIdle, "qwen3-27b", ""},
			{"opencode", "oc-draft", StateDraft, "qwen3-27b", ""},
			// The cursor below the prompt row: two lines, or one wrapped.
			{"claude", "cl-draft-lines", StateDraft, "Sonnet 5.5", "low"},
			{"claude", "cl-draft-wrapped", StateDraft, "Sonnet 5.5", "low"},
			{"codex", "cx-draft-lines", StateDraft, "GPT-6.2-Sol", "xhigh"},
			{"opencode", "oc-draft-lines", StateDraft, "qwen3-27b", ""},
			{"opencode", "oc-busy1", StateBusy, "qwen3-27b", ""},
			{"opencode", "oc-waiting", StateWaiting, "", ""},
			{"opencode", "oc-done", StateIdle, "qwen3-27b", ""},
		}
		for _, c := range cases {
			got := ReadScreen(profileNamed(t, c.profile), loadScreen(t, c.screen))
			if got.State != c.state || got.Model != c.model || got.Effort != c.effort {
				t.Errorf("%s: got %+v, want state %q model %q effort %q", c.screen, got, c.state, c.model, c.effort)
			}
		}
	})

	t.Run("[TC-PDAUTO-047] a narrow pane's cut status line and the spinner row read busy; idle screens at 50, 80 and 120 columns do not", func(t *testing.T) {
		claude := profileNamed(t, "claude")
		// Claude Code 2.1.346 at 50 columns with background shells (2026-12-14): the
		// hint is `esc to i…` or `esc to …`, and the spinner row is drawn above it.
		for _, name := range []string{"cl50-busy-stream-shell", "cl50-busy-tool-shells", "cl50-busy-below-notice"} {
			if got := ReadScreen(claude, loadScreen(t, name)); got.State != StateBusy {
				t.Errorf("%s: read %q, want busy", name, got.State)
			}
		}
		for _, name := range []string{"cl50-idle-shell", "cl50-idle-shells", "cl80-idle-shell", "cl120-idle-shell", "cl-idle", "cl-done", "clw-cancelled", "cl50-interrupted-tool", "cl50-interrupted-stream", "cl50-interrupted-permission"} {
			if got := ReadScreen(claude, loadScreen(t, name)); got.State != StateIdle {
				t.Errorf("%s: read %q, want idle", name, got.State)
			}
		}
		lines := map[string]bool{
			"  ⏵⏵ bypass permissions on · 1 shell · esc to i…": true,
			"  ⏵⏵ bypass permissions on · 2 shells · esc to …": true,
			"  ⏵⏵ bypass permissions on · e…":                  true,
			"  esc to interr…":                                 true,
			"✶ Pollinating… (2s · ↓ 198 tokens)":               true,
			"✢ Perusing…":                                      true,
			"* Compacting conversation… (3s · ↓ 1.2k tokens)":  true,
			"  ⏵⏵ bypass permissions on · 1 shell · ↓ to man…": false,
			"  ⏵⏵ bypass permissions on · /tasks to see suba…": false,
			"  ⏵⏵ bypass permissions on · esc again to cl…":    false,
			"✻ Baked for 4s · done 4:25 AM":                    false,
			"✻ Crunched for 6s · done 4:45 AM · 1 shell still": false,
			"  ✶ Pollinating… (2s)":                            false,
			"  An answer that trails off…":                     false,
			"❯ a prompt about esc to i…":                       false,
		}
		for line, busy := range lines {
			got := ReadScreen(claude, Screen{Lines: []string{line}, CursorY: 5})
			if (got.State == StateBusy) != busy {
				t.Errorf("%q: read %q, want busy %v", line, got.State, busy)
			}
		}
	})

	t.Run("[TC-PDAUTO-003] a screen no rule knows is not called idle", func(t *testing.T) {
		got := ReadScreen(profileNamed(t, "claude"), Screen{Lines: []string{"$ ls", "README.md"}, CursorY: 1})
		if got.State != "" {
			t.Fatalf("an unrecognised screen read as %q", got.State)
		}
	})

	t.Run("[TC-PDAUTO-003] wide glyphs before the cursor still count as a draft", func(t *testing.T) {
		row := "❯ 한글 입력"
		got := ReadScreen(profileNamed(t, "claude"), Screen{Lines: []string{row}, CursorX: 2 + 4 + 1 + 4, CursorY: 0})
		if got.State != StateDraft {
			t.Fatalf("a Korean draft read as %q", got.State)
		}
	})
}
