package agent

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

// drawnBox is how Claude Code and Codex draw the rows around the cursor of an
// idle screen: the frame grey, the text after the mark faint when it is their own
// hint and plain when a person typed it (activity.TestOnlyHint has the recorded rows).
func drawnBox(screen activity.Screen, hint bool) func(context.Context) ([]string, error) {
	return func(context.Context) ([]string, error) {
		var rows []string
		for y := max(0, screen.CursorY-1); y <= min(len(screen.Lines)-1, screen.CursorY+1); y++ {
			row := screen.Lines[y]
			if y != screen.CursorY {
				rows = append(rows, "\x1b[38;2;136;136;136m"+row+"\x1b[39m")
				continue
			}
			text := []rune(row)
			if hint && len(text) > 2 {
				row = string(text[:2]) + "\x1b[2m" + string(text[2:]) + "\x1b[0m"
			}
			rows = append(rows, row)
		}
		return rows, nil
	}
}

// boxWith is an idle CLI whose box holds text with the cursor at its start.
func boxWith(profile, text string, hint bool) dispatchLook {
	look := at(activity.StateIdle, profile)
	look.screen.Lines = slices.Clone(look.screen.Lines)
	look.screen.Lines[2] += text
	look.drawn = drawnBox(look.screen, hint)
	return look
}

func TestDispatchOverATextWithTheCursorAtItsStart(t *testing.T) {
	t.Run("[TC-PDAUTO-469] a text in the input box with the cursor at its start keeps a prompt out, and the CLI's hint does not", func(t *testing.T) {
		for _, profile := range []string{"claude", "codex"} {
			held := &scripted{looks: []dispatchLook{boxWith(profile, "half a thou", false)}}
			_, err := quick().send(context.Background(), held, "/exit", true)
			codeIs(t, err, "NOT_READY")
			if _, message := codeOf(err); len(held.writes) != 0 || !strings.Contains(message, "already") {
				t.Errorf("%s: wrote %q, said %q", profile, held.writes, message)
			}
			hint := &scripted{looks: []dispatchLook{boxWith(profile, "Ask for anything", true)}}
			_, _ = quick().send(context.Background(), hint, "hello", false)
			if !slices.Equal(hint.writes, []string{"hello"}) {
				t.Errorf("%s: over the hint it wrote %q, want the text", profile, hint.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-469] a text typed between the look and the paste keeps it out too", func(t *testing.T) {
		target := &scripted{
			looks:  []dispatchLook{at(activity.StateIdle, "claude"), boxWith("claude", "half a thou", false)},
			refuse: map[int]error{0: errors.New("SEND_OUTPUT_CHANGED")},
		}
		_, err := quick().send(context.Background(), target, "hello", true)
		codeIs(t, err, "NOT_READY")
		if len(target.writes) != 0 {
			t.Fatalf("wrote %q", target.writes)
		}
	})

	t.Run("[TC-PDAUTO-469] when the rows cannot be read nothing is typed; a session engine that does not have them, and a CLI that draws no colours, are typed into on idle, as before", func(t *testing.T) {
		look := boxWith("claude", "Try \"fix errors\"", true)
		look.drawn = func(context.Context) ([]string, error) { return nil, errors.New("DISPATCH_FAILED") }
		target := &scripted{looks: []dispatchLook{look}}
		_, err := quick().send(context.Background(), target, "hello", true)
		codeIs(t, err, "NOT_READY")
		if len(target.writes) != 0 {
			t.Fatalf("wrote %q", target.writes)
		}
		// A CLI told to draw no colours draws its hint like a text.
		look.drawn = func(context.Context) ([]string, error) { return look.screen.Lines[1:4], nil }
		target = &scripted{looks: []dispatchLook{look}}
		_, _ = quick().send(context.Background(), target, "hello", false)
		if !slices.Equal(target.writes, []string{"hello"}) {
			t.Fatalf("where no colour is drawn it wrote %q, want the text", target.writes)
		}
		if look.drawn = drawnBy(nativeSession.Reply{Lines: look.screen.Lines}); look.drawn != nil {
			t.Fatal("an engine that sent no drawn rows is taken to have sent some")
		}
		target = &scripted{looks: []dispatchLook{look}}
		_, _ = quick().send(context.Background(), target, "hello", false)
		if !slices.Equal(target.writes, []string{"hello"}) {
			t.Fatalf("wrote %q, want the text", target.writes)
		}
	})
}
