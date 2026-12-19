package agent

import (
	"bufio"
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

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
