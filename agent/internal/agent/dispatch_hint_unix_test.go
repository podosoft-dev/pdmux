//go:build !windows

package agent

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
)

// TestDrawnBox sends a prompt to a program that draws Claude Code's input box, in
// a tmux pane and in a native session: how the box's text is drawn has to come
// through both.
func TestDrawnBox(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "pdmux-drawn-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	t.Setenv("TMUX", "")
	// The program named claude draws its box with the text given and keeps what it reads.
	claude := filepath.Join(root, "claude")
	rule := strings.Repeat("─", 40)
	script := "#!/bin/sh\nstty raw -echo\n" +
		`printf '\033[2J\033[H\033[38;2;136;136;136m` + rule + `\033[39m\r\n❯\302\240%b\r\n\033[38;2;136;136;136m` + rule + `\033[39m\033[2;3H' "$1"` + "\ncat > \"$2\"\n"
	if err := os.WriteFile(claude, []byte(fakeCLI(script)), 0o755); err != nil {
		t.Fatal(err)
	}
	// A shell with job control, so the program has the terminal to itself.
	command := func(box, read string) string {
		return fmt.Sprintf("set -m; '%s' '%s' '%s'; true", claude, box, read)
	}
	const hint, typed = `\033[7mr\033[0;2mun the tests again\033[0m`, `\033[7mh\033[0malf a thought`
	observer := activity.NewObserver(activity.Options{})

	tmuxTarget := func(t *testing.T, box, read string) dispatchTarget {
		binary, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("tmux is required for this test")
		}
		socket, wrapper := filepath.Join(root, "s"), filepath.Join(root, "tmux")
		if err := os.WriteFile(wrapper, []byte(fmt.Sprintf("#!/bin/sh\nexec %q -S %q -f /dev/null \"$@\"\n", binary, socket)), 0o755); err != nil {
			t.Fatal(err)
		}
		name := filepath.Base(read)
		t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
		output, err := exec.Command(wrapper, "new-session", "-d", "-P", "-F", "#{session_id}", "-s", name, "-x", "80", "-y", "10", "bash", "--norc", "--noprofile", "-c", command(box, read)).CombinedOutput()
		if err != nil {
			t.Fatalf("tmux: %v %s", err, output)
		}
		return tmuxDispatch{tmux: wrapper, observer: observer, snapshot: activity.Snapshot, profiles: observer.Profiles(), id: strings.TrimSpace(string(output)), buffer: "drawn"}
	}
	nativeTarget := func(t *testing.T, box, read string) dispatchTarget {
		ctx, cancel := context.WithCancel(context.Background())
		done, dir := make(chan struct{}), t.TempDir()
		go func() {
			defer close(done)
			_ = nativeSession.Serve(ctx, dir, "0.1.0-spec", func(cols, rows int, _ string) (nativeSession.Process, error) {
				return term.Spawn(term.Spec{File: "bash", Args: []string{"--norc", "--noprofile", "-c", command(box, read)}, Cols: cols, Rows: rows, Dir: root})
			})
		}()
		client := &nativeSession.Client{Root: dir, Version: "0.1.0-spec"}
		waitUntil(t, "the engine", func() bool {
			_, err := client.Request(ctx, nativeSession.Request{Action: "ping"})
			return err == nil
		})
		view, err := client.Attach(ctx, nativeSession.Request{Action: "create", Name: "drawn", Cols: 80, Rows: 10})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_, _ = client.Request(ctx, nativeSession.Request{Action: "terminate", ID: view.Info.ID})
			view.Close()
			cancel()
			<-done
		})
		return nativeDispatch{client: client, observer: observer, id: view.Info.ID}
	}

	for backend, open := range map[string]func(*testing.T, string, string) dispatchTarget{"tmux": tmuxTarget, "native": nativeTarget} {
		for _, c := range []struct{ name, box, want string }{{"hint", hint, "hello"}, {"typed", typed, ""}} {
			t.Run("[TC-PDAUTO-469] in a "+backend+" session, over a box that holds a "+c.name+" text", func(t *testing.T) {
				read := filepath.Join(root, backend+"-"+c.name)
				target := open(t, c.box, read)
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				waitUntil(t, "the box", func() bool {
					seen, err := target.look(ctx)
					return err == nil && seen.state() == activity.StateIdle && seen.profile() == "claude" && seen.pgid > 0
				})
				d := quick()
				d.boxFor = 100 * time.Millisecond
				_, err := d.send(ctx, target, "hello", false)
				code, _ := codeOf(err)
				if c.want == "" && code != "NOT_READY" {
					t.Errorf("the send answered %v, want NOT_READY", err)
				}
				got := func() string { data, _ := os.ReadFile(read); return string(data) }
				if c.want != "" {
					waitUntil(t, "the text to arrive", func() bool { return got() != "" })
				} else {
					time.Sleep(200 * time.Millisecond)
				}
				if got() != c.want {
					t.Errorf("the program read %q, want %q", got(), c.want)
				}
			})
		}
	}
}
