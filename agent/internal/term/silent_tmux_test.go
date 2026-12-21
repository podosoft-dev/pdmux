//go:build !windows

package term

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestTmuxWithoutAnAnswer(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	for _, c := range []struct {
		name, does string
		silent     bool
	}{
		{"it was ended before it could", "kill -9 $$", true},
		{"it knows no such session", "echo \"can't find session: w1\" >&2; exit 1", false},
		{"there is no server", "echo \"no server running on /tmp/tmux-1000/default\" >&2; exit 1", false},
		{"[TC-PDAUTO-692] its server broke off", "echo \"server exited unexpectedly\" >&2; exit 1", true},
		{"[TC-PDAUTO-692] its socket is another user's", "echo \"error connecting to /tmp/tmux-0/default (Permission denied)\" >&2; exit 1", true},
	} {
		t.Run("[TC-PDAUTO-640] a tmux that gave no answer is told from one that answered: "+c.name, func(t *testing.T) {
			if err := os.WriteFile(filepath.Join(bin, muxBinary), []byte("#!/bin/sh\n"+c.does+"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			if _, err := hostTmux("display-message", "-p", "-t", "=w1:", "#{session_id}"); err == nil || errors.Is(err, errTmuxSilent) != c.silent {
				t.Errorf("answered %v", err)
			}
		})
	}
}
