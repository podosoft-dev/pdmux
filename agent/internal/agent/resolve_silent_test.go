package agent

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// A terminal remembers a path answered "no file", so only a session that could be asked for
// answers so.
func TestResolveWithoutAnAnswer(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "notes.md"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name       string
		says       sys.Result
		late       time.Duration
		said, file bool
	}{
		{"tmux names the folder", sys.Result{Stdout: "$3\t" + home + "\t" + home + "\n"}, 0, true, true},
		{"tmux knows no such session", sys.Result{Code: 1, Stderr: "can't find session: $3"}, 0, true, false},
		{"tmux answers with nothing for it", sys.Result{}, 0, true, false},
		{"there is no server", sys.Result{Code: 1, Stderr: "no server running on /tmp/tmux-1000/default"}, 0, true, false},
		{"there is no tmux", sys.Result{Code: -1, NotFound: true}, 0, true, false},
		{"tmux failed", sys.Result{Code: 1, Stderr: "server exited unexpectedly"}, 0, false, false},
		{"tmux was stopped", sys.Result{Code: -1, TimedOut: true}, 0, false, false},
		{"tmux answers too late", sys.Result{Stdout: "$3\t" + home + "\t" + home + "\n"}, time.Second, false, false},
	} {
		t.Run("[TC-PDAUTO-692] a path is no file only when its session could be asked for: "+c.name, func(t *testing.T) {
			r := PathResolver{Home: home, Budget: 100 * time.Millisecond, Tmux: func(context.Context, ...string) sys.Result {
				time.Sleep(c.late)
				return c.says
			}}
			frame := r.frame(context.Background(), "id", "$3", []string{"notes.md"})
			if frame != nil != c.said {
				t.Fatalf("answered %+v", frame)
			}
			if frame != nil && (len(frame.Resolved.Entries) != 1 || frame.Resolved.Entries[0].File != nil != c.file) {
				t.Errorf("answered %+v", frame.Resolved)
			}
		})
	}
}
