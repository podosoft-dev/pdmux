package cli

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestSessionDispatchCommand(t *testing.T) {
	t.Run("[TC-PDAUTO-022] the prompt is read from stdin, never from the command line", func(t *testing.T) {
		for _, argv := range [][]string{
			{"send", "work", "fix the tests"},
			{"send", "work", "--text", "fix the tests"},
			{"send"},
			{"send", "work", "--program", "claude"},
			{"start", "work"},
			{"state", "work", "--model"},
		} {
			var stderr bytes.Buffer
			code := Main(context.Background(), append([]string{"session"}, argv...), Deps{Stdout: &bytes.Buffer{}, Stderr: &stderr})
			if code != exitRefused || !strings.Contains(stderr.String(), "< prompt.txt") {
				t.Fatalf("%q: exit %d\n%s", argv, code, stderr.String())
			}
		}
		parsed, ok := parseDispatchArgs([]string{"work", "--tmux", "--no-submit", "--model", "opus", "--cwd", "~/w"})
		if !ok || parsed.name != "work" || !parsed.tmux || !parsed.noSubmit || parsed.model != "opus" || parsed.cwd != "~/w" || parsed.mode != "default" {
			t.Fatalf("parsed %+v", parsed)
		}
	})

	t.Run("[TC-PDAUTO-022] a refusal prints its code and exits non-zero", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		busy, profile := "busy", "claude"
		code := printDispatch(protocol.DispatchResult{Code: "NOT_READY", Message: "The session is busy", Activity: &protocol.MuxActivity{State: busy, Profile: &profile}}, "send", false, Deps{Stdout: &stdout, Stderr: &stderr})
		if code != exitFailed || !strings.HasPrefix(stderr.String(), "NOT_READY: ") || stdout.Len() != 0 {
			t.Fatalf("exit %d, stdout %q, stderr %q", code, stdout.String(), stderr.String())
		}
		stdout.Reset()
		code = printDispatch(protocol.DispatchResult{Code: "ok", Activity: &protocol.MuxActivity{State: busy, Profile: &profile}}, "state", false, Deps{Stdout: &stdout, Stderr: &stderr})
		if code != exitOK || stdout.String() != "busy\tclaude\n" {
			t.Fatalf("exit %d, stdout %q", code, stdout.String())
		}
	})
}
