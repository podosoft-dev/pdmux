//go:build unix

package cli

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
)

func TestSessionDispatchTells(t *testing.T) {
	t.Run("[TC-PDCOORD-343] the running agent hears of a key before it is pressed, and with an agent too busy to hear nothing is", func(t *testing.T) {
		was := hookWaitClock
		t.Cleanup(func() { hookWaitClock = was })
		hookWaitClock = &quickClock{}
		var asked []local.Request
		tell := func(answers ...any) error {
			asked = nil
			return tellTyped(t.Context(), func(_ context.Context, path string, request local.Request) (local.Response, error) {
				asked = append(asked, request)
				answer := answers[min(len(asked), len(answers))-1]
				if err, ok := answer.(error); ok {
					return local.Response{}, err
				}
				return local.Response{Code: answer.(string)}, nil
			}, "/sock", "tmux:$3")(0)
		}
		if err := tell(local.CodeBusy, errors.New("cut off"), local.CodeOK); err != nil || len(asked) != 3 || asked[2].Op != local.OpTyped || asked[2].Session != "tmux:$3" {
			t.Errorf("%v, asked %+v", err, asked)
		}
		// No agent runs, or one from before this.
		for _, answer := range []any{local.ErrUnreachable, local.CodeNotInSession} {
			if err := tell(answer); err != nil || len(asked) != 1 {
				t.Errorf("%v: %v, asked %d times", answer, err, len(asked))
			}
		}
		if err := tell(local.CodeBusy); err == nil || len(asked) != typedTries {
			t.Errorf("%v, asked %d times", err, len(asked))
		}
	})

	t.Run("[TC-PDCOORD-343] a command that types into a session tells the running agent first, and types nothing while it cannot", func(t *testing.T) {
		binary, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("tmux is required for this test")
		}
		root, err := os.MkdirTemp("/tmp", "pdmux-tells-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(root) })
		wrapper := filepath.Join(root, "tmux")
		writeFileAt(t, wrapper, "#!/bin/sh\nexec '"+binary+"' -S '"+root+"/s' -f /dev/null \"$@\"\n", 0o755)
		writeFileAt(t, filepath.Join(root, "claude"), "#!/bin/sh\nsleep 5\n", 0o755)
		t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
		t.Setenv("TMUX", "")
		t.Setenv("HOME", root)
		run := func(args ...string) string {
			out, _ := exec.Command(wrapper, args...).CombinedOutput()
			return strings.TrimSpace(string(out))
		}
		t.Cleanup(func() { run("kill-server") })
		id := run("new-session", "-d", "-P", "-F", "#{session_id}", "-s", "work", "-x", "100", "-y", "20", "bash --norc --noprofile")
		for until := time.Now().Add(5 * time.Second); !strings.Contains(run("capture-pane", "-p", "-t", id), "$") && time.Now().Before(until); {
			time.Sleep(20 * time.Millisecond)
		}
		was := hookWaitClock
		t.Cleanup(func() { hookWaitClock = was })
		hookWaitClock = &quickClock{}

		var asked []local.Request
		var stderr bytes.Buffer
		deps := Deps{Stdout: &bytes.Buffer{}, Stderr: &stderr, Env: map[string]string{"HOME": root, "PATH": os.Getenv("PATH")},
			LocalAsk: func(_ context.Context, _ string, request local.Request) (local.Response, error) {
				asked = append(asked, request)
				return local.Response{Code: local.CodeBusy}, nil
			}}
		code := Main(t.Context(), []string{"session", "start", "work", "--tmux", "--program", "claude"}, deps)
		if code != exitFailed || len(asked) != typedTries || asked[0].Op != local.OpTyped || asked[0].Session != "tmux:"+id {
			t.Errorf("exit %d, asked %+v: %s", code, asked, stderr.String())
		}
		if screen := run("capture-pane", "-p", "-t", id); strings.Contains(screen, "claude") {
			t.Errorf("typed: %s", screen)
		}
	})
}
