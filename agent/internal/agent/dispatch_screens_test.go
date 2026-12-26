package agent

import (
	"bufio"
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// recorded is a look at a recorded screen (activity/testdata/screens), read by
// the built-in profile as the observer reads it: a screen no rule knows is
// `unknown`.
func recorded(t *testing.T, profile, name string) dispatchLook {
	t.Helper()
	file, err := os.Open(filepath.Join("..", "activity", "testdata", "screens", name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	var screen activity.Screen
	for first := true; scanner.Scan(); first = false {
		if !first {
			screen.Lines = append(screen.Lines, scanner.Text())
			continue
		}
		fields := strings.Fields(scanner.Text())
		if len(fields) < 4 || fields[1] != "cursor" {
			t.Fatalf("%s: no cursor header", name)
		}
		screen.CursorX, _ = strconv.Atoi(fields[2])
		screen.CursorY, _ = strconv.Atoi(fields[3])
	}
	for _, candidate := range activity.Builtin() {
		if candidate.ID == profile {
			state := activity.ReadScreen(candidate, screen).State
			if state == "" {
				state = activity.StateUnknown
			}
			look := at(state, profile)
			look.screen = screen
			// Each recorded idle screen with text in its box shows the CLI's own hint.
			look.drawn = drawnBox(screen, true)
			return look
		}
	}
	t.Fatalf("no profile %s", profile)
	return dispatchLook{}
}

func TestDispatchOnRecordedScreens(t *testing.T) {
	t.Run("[TC-PDAUTO-901] nothing is typed under a question of opencode that no hook tells of, at any width", func(t *testing.T) {
		for _, name := range []string{"oc-question-01-single-w40", "oc-question-03-own-typed", "oc-question-07-two-w40", "oc-question-08-confirm-w60"} {
			look := recorded(t, "opencode", name)
			if look.state() != activity.StateWaiting {
				t.Fatalf("%s: read %q", name, look.state())
			}
			target := &scripted{looks: []dispatchLook{look}}
			_, err := quick().send(context.Background(), target, "hello", true)
			codeIs(t, err, "NOT_READY")
			if len(target.writes) != 0 {
				t.Fatalf("%s: wrote %q", name, target.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-902] nothing is typed into Codex in shell mode, empty or with a command typed", func(t *testing.T) {
		for _, name := range []string{"cx-shell", "cx-shell-typed", "cx-shell-w24", "cx-shell-w40-typed"} {
			target := &scripted{looks: []dispatchLook{recorded(t, "codex", name)}}
			_, err := quick().send(context.Background(), target, "rm -rf build", true)
			codeIs(t, err, "NOT_READY")
			if len(target.writes) != 0 {
				t.Fatalf("%s: wrote %q", name, target.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-902] Codex's shell box reads as a draft at any width, under the echo of an older prompt", func(t *testing.T) {
		for _, width := range []int{100, 40, 24, 22, 21, 20} {
			for _, row := range []string{"! ", "! rm -rf build"} {
				look := codexBox(t, width, row, "Shell mode")
				if look.state() != activity.StateDraft {
					t.Fatalf("%d %q: read %q", width, row, look.state())
				}
				target := &scripted{looks: []dispatchLook{look}}
				_, err := quick().send(context.Background(), target, "rm -rf build", true)
				codeIs(t, err, "NOT_READY")
				if len(target.writes) != 0 {
					t.Fatalf("%d %q: wrote %q", width, row, target.writes)
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-902] no Enter follows a text that landed in Codex's shell box", func(t *testing.T) {
		idle := codexBox(t, 60, "› Ask Codex to do anything", "")
		if idle.state() != activity.StateIdle {
			t.Fatalf("read %q", idle.state())
		}
		for _, shell := range []dispatchLook{
			codexBox(t, 60, "! rm -rf build", "Shell mode"),
			codexBox(t, 20, "! rm -rf\n  build", "Shell mode"),
		} {
			for _, before := range []int{1, 2, 3, 4} {
				var looks []dispatchLook
				for range before {
					looks = append(looks, idle)
				}
				target := &scripted{looks: append(looks, shell)}
				_, err := quick().send(context.Background(), target, "rm -rf build", true)
				codeIs(t, err, "PASTE_UNCONFIRMED")
				if got := strings.Join(target.writes, "|"); got != "rm -rf build" {
					t.Fatalf("%d looks: writes %q", before, target.writes)
				}
			}
		}
		// The same under a question the hooks still tell of.
		asked, shell := idle, codexBox(t, 60, "! rm -rf build", "Shell mode")
		asked.activity = at(activity.StateWaiting, "codex").activity
		shell.activity = asked.activity
		target := &scripted{looks: []dispatchLook{asked, shell}}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, err := quick().keys(ctx, target, nil, "rm -rf build", true, "codex")
		codeIs(t, err, "PASTE_UNCONFIRMED")
		if got := strings.Join(target.writes, "|"); got != "rm -rf build" {
			t.Fatalf("writes %q", target.writes)
		}
	})

	t.Run("[TC-PDAUTO-902] no second Enter goes into a shell box a person opened under the prompt's echo", func(t *testing.T) {
		rule := strings.Repeat("─", 40)
		look := func(state string, y, x int, lines ...string) dispatchLook {
			screen := activity.Screen{Lines: lines, CursorX: x, CursorY: y}
			if state == "" {
				state = readState("codex", screen)
			}
			seen := at(state, "codex")
			seen.screen, seen.drawn = screen, drawnBox(screen, true)
			return seen
		}
		for _, state := range []string{"", activity.StateBusy} {
			target := &scripted{looks: []dispatchLook{
				look("", 3, 2, "", "", rule, "› Ask Codex to do anything", rule, "  GPT"),
				look("", 3, 8, "", "", rule, "› fix it", rule, "  GPT"),
				look(state, 5, 14, "", "› fix it", "", "", rule, "! rm -rf build", rule, "  GPT"),
			}}
			_, _ = quick().send(context.Background(), target, "fix it", true)
			if got := strings.Join(target.writes, "|"); got != "fix it|\r" {
				t.Fatalf("%q: writes %q, want the text and one Enter", state, target.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-902] a text that starts with ! goes into Codex as a text, and into others as it is", func(t *testing.T) {
		target := &scripted{looks: []dispatchLook{
			codexBox(t, 60, "› Ask Codex to do anything", ""),
			codexBox(t, 60, "›  !important: read this", ""),
			at(activity.StateBusy, "codex"),
		}}
		_, err := quick().send(context.Background(), target, "!important: read this", true)
		codeIs(t, err, "ok")
		if got := strings.Join(target.writes, "|"); got != " !important: read this|\r" {
			t.Fatalf("writes %q", target.writes)
		}
		gemini := &scripted{looks: []dispatchLook{recorded(t, "gemini", "gm-idle-80")}}
		_, _ = quick().send(context.Background(), gemini, "!x", false)
		if len(gemini.writes) == 0 || gemini.writes[0] != "!x" {
			t.Fatalf("Gemini CLI was given %q", gemini.writes)
		}
	})

	t.Run("[TC-PDAUTO-902] the words Shell mode in Codex's output, or a command it ran, leave it idle", func(t *testing.T) {
		output := codexBox(t, 60, "› Ask Codex to do anything", "")
		output.screen.Lines[2] = "                    Shell mode"
		for _, look := range []dispatchLook{output, recorded(t, "codex", "cx-shell-erased"), recorded(t, "codex", "cx-shell-echoed")} {
			if state := readState("codex", look.screen); state != activity.StateIdle {
				t.Fatalf("read %q", state)
			}
		}
	})

	t.Run("[TC-PDAGENT-460] an exit command is sent once to a CLI that keeps the terminal for seconds after it", func(t *testing.T) {
		leaving := recorded(t, "opencode", "oc-exit-leaving")
		target := &scripted{looks: []dispatchLook{recorded(t, "opencode", "oc-idle"), recorded(t, "opencode", "oc-exit-typed"), leaving}}
		seen, err := quick().send(context.Background(), target, "/exit", true)
		codeIs(t, err, "ok")
		if got := strings.Join(target.writes, "|"); got != "/exit|\r" {
			t.Fatalf("writes %q, want the command and one Enter", got)
		}
		// Neither the shell nor a question: whoever waits for the end goes on waiting.
		if state := seen.state(); state != activity.StateUnknown {
			t.Fatalf("the screen it leaves behind reads %q", state)
		}
	})

	t.Run("[TC-PDAGENT-465] a prompt of several lines goes into Gemini CLI as one paste and is sent once", func(t *testing.T) {
		for _, prompt := range []struct{ text, drawn string }{
			{"first line\nsecond line\n  third, indented", "gm-draft-lines-80"},
			// Gemini CLI draws a long paste as one row, `[Pasted Text: 31 lines]`.
			{strings.Repeat("a line of a long prompt\n", 30), "gm-draft-big-40"},
		} {
			// tmux cannot say whether a CLI takes a paste as one: the profile does (`paste`).
			target := &scripted{looks: []dispatchLook{recorded(t, "gemini", "gm-idle-80"), recorded(t, "gemini", prompt.drawn), recorded(t, "gemini", "gm-busy-80")}}
			seen, err := quick().send(context.Background(), target, prompt.text, true)
			codeIs(t, err, "ok")
			if len(target.writes) != 2 || target.writes[0] != prompt.text || target.writes[1] != "\r" {
				t.Fatalf("writes %q, want the whole prompt and one Enter", target.writes)
			}
			if seen.state() != activity.StateBusy {
				t.Fatalf("after the prompt it reads %q", seen.state())
			}
		}
	})

	t.Run("[TC-PDAGENT-463] nothing is typed into Gemini CLI at its first start's screens, at a question or beside a person's text", func(t *testing.T) {
		for _, name := range []string{"gm-first-trust-80", "gm-first-auth-40", "gm-first-key-120", "gm-ask-shell-80", "gm-ask-shown-120", "gm-busy-focused-80", "gm-draft-40", "gm-shell-mode-40"} {
			target := &scripted{looks: []dispatchLook{recorded(t, "gemini", name)}}
			_, err := quick().send(context.Background(), target, "hello", true)
			codeIs(t, err, "NOT_READY")
			if len(target.writes) != 0 {
				t.Fatalf("%s: wrote %q", name, target.writes)
			}
		}
		// Once a person trusted the folder, the first prompt goes in below the dialog they answered.
		target := &scripted{looks: []dispatchLook{recorded(t, "gemini", "gm-idle-trusted-80"), recorded(t, "gemini", "gm-draft-trusted-80"), recorded(t, "gemini", "gm-busy-80")}}
		_, err := quick().send(context.Background(), target, "/quit", true)
		codeIs(t, err, "ok")
		if got := strings.Join(target.writes, "|"); got != "/quit|\r" {
			t.Fatalf("writes %q, want the text and one Enter", got)
		}
	})
}

// codexBox is a look at Codex's box holding row, its cursor at the end of the last line, below
// the echo of an older prompt and above a footer that ends in label.
func codexBox(t *testing.T, width int, row, label string) dispatchLook {
	t.Helper()
	rule := strings.Repeat("─", width)
	rows := strings.Split(row, "\n")
	lines := append([]string{"› hello", "", "• lab reply.", "", rule}, rows...)
	screen := activity.Screen{CursorX: len([]rune(rows[len(rows)-1])), CursorY: len(lines) - 1}
	if strings.HasPrefix(row, "› Ask") {
		screen.CursorX = 2
	}
	if label != "" {
		label = strings.Repeat(" ", width-len(label)-1) + label + " "
	}
	screen.Lines = append(lines, rule, "  GPT-6 Luna low", label)
	look := at(readState("codex", screen), "codex")
	look.screen = screen
	look.drawn = drawnBox(screen, true)
	return look
}

func readState(profile string, screen activity.Screen) string {
	for _, candidate := range activity.Builtin() {
		if candidate.ID == profile {
			if state := activity.ReadScreen(candidate, screen).State; state != "" {
				return state
			}
		}
	}
	return activity.StateUnknown
}
