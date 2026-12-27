package agent

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
)

// [TC-PDAGENT-172] tmux's output is parsed the same with no locale at all.
//
// ⚠ tmux 3.4 prints a tab, and every non-ASCII byte, as `_` when neither LANG nor
// LC_* names UTF-8 (a service started with no locale). Every format the agent
// splits on a tab, and every session or folder name with a Korean letter in it,
// was affected. The server here is private (own TMUX_TMPDIR, no TMUX) and the
// locale is stripped from this process, which is what the agent's own calls
// inherit.
func TestTmuxOutputWithoutLocale(t *testing.T) {
	tmux, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux is not installed")
	}
	// The socket path is limited to about a hundred bytes, so the directory is short.
	tmp, err := os.MkdirTemp("", "pdl")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmp) })
	// tmux names a folder by its path without links, and /var on macOS is one.
	if tmp, err = filepath.EvalSymlinks(tmp); err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(tmp, "h")
	work := filepath.Join(home, "\uD55C\uAE00 \uD3F4\uB354")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "note.md"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMUX_TMPDIR", tmp)
	t.Setenv("TMUX", "")
	os.Unsetenv("TMUX")
	for _, name := range []string{"LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_COLLATE"} {
		t.Setenv(name, "")
		os.Unsetenv(name)
	}
	server := func(args ...string) *exec.Cmd {
		cmd := exec.Command(tmux, args...)
		cmd.Env = os.Environ()
		return cmd
	}
	if out, err := server("new-session", "-d", "-s", "\uC138\uC158", "-c", work, "sleep 300").CombinedOutput(); err != nil {
		t.Fatalf("tmux new-session: %v: %s", err, out)
	}
	t.Cleanup(func() { _ = server("kill-server").Run() })

	id := strings.TrimSpace(mustRun(t, server("-u", "display-message", "-p", "-t", "\uC138\uC158", "#{session_id}")))
	// A pane is in its folder a moment after its session exists: until then tmux 3.6 answers with
	// the folder of its server, or with nothing.
	at := ""
	for end := time.Now().Add(waitFor); at != work && time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		at = strings.TrimSpace(mustRun(t, server("-u", "display-message", "-p", "-t", id, "#{pane_current_path}")))
	}
	if at != work {
		t.Fatalf("the pane is in %q, want %q", at, work)
	}
	ctx := context.Background()

	t.Run("[TC-PDAGENT-172] a path inside the home resolves", func(t *testing.T) {
		resolver := PathResolver{Home: home, Tmux: HostTmux}
		entries, _ := resolver.Resolve(ctx, id, []string{"note.md", filepath.Join(work, "note.md"), "~/\uD55C\uAE00 \uD3F4\uB354/note.md"})
		for _, entry := range entries {
			if entry.File == nil || *entry.File != "\uD55C\uAE00 \uD3F4\uB354/note.md" {
				t.Errorf("%q resolved to %v, want \uD55C\uAE00 \uD3F4\uB354/note.md", entry.Path, entry.File)
			}
		}
	})
	t.Run("[TC-PDAGENT-172] the pane list splits into its fields", func(t *testing.T) {
		panes, ok := activity.ListPanes(ctx, tmux)
		if !ok || len(panes) != 1 || panes[0].Session != id {
			t.Errorf("ListPanes = %+v, %v; want one pane of %s", panes, ok, id)
		}
	})
	t.Run("[TC-PDAGENT-172] a session name keeps its letters", func(t *testing.T) {
		reading := collect.ReadSessions(ctx, 4_000)
		if len(reading.Sessions) != 1 || reading.Sessions[0].Name != "\uC138\uC158" {
			t.Errorf("ReadSessions = %+v, want one session named \uC138\uC158", reading.Sessions)
		}
	})
}

func mustRun(t *testing.T, cmd *exec.Cmd) string {
	t.Helper()
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%v: %v", cmd.Args, err)
	}
	return string(out)
}
