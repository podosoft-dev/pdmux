//go:build linux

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
)

// TestDispatchIntoAnOpenMenuRealCLI sends prompts to the real CLI (realCLI) with
// and without a menu open in it. The CLI is told to find its model where nobody
// listens, so a prompt that goes in ends in an error and asks no model anything.
func TestDispatchIntoAnOpenMenuRealCLI(t *testing.T) {
	r := newRealCLI(t)
	folder := r.folder(t, "menu")
	r.trust(t, folder)
	tmux := func(args ...string) string {
		t.Helper()
		output, err := exec.Command(r.wrapper, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("tmux %q: %v %s", args, err, output)
		}
		return string(output)
	}
	create := exec.Command("env", "-i", "HOME="+r.home, "PATH="+filepath.Dir(r.claude)+":/usr/local/bin:/usr/bin:/bin",
		"TERM=xterm-256color", "LANG=C.UTF-8", "ANTHROPIC_API_KEY="+r.key, "ANTHROPIC_BASE_URL=http://127.0.0.1:9", "CLAUDE_CODE_MAX_RETRIES=0",
		"DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
		r.wrapper, "new-session", "-d", "-s", "menu", "-x", "100", "-y", "45", "-c", folder, "bash --norc --noprofile")
	if output, err := create.CombinedOutput(); err != nil {
		t.Fatalf("tmux: %v %s", err, output)
	}
	observer := activity.NewObserver(activity.Options{})
	target := tmuxDispatch{tmux: r.wrapper, observer: observer, snapshot: activity.Snapshot, profiles: observer.Profiles(), id: strings.TrimSpace(tmux("display-message", "-p", "-t", "menu", "#{session_id}")), buffer: "pdmux-menu"}
	d := newDispatcher(observer.Profiles())
	d.observer = observer
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	screen := func() string { return tmux("capture-pane", "-p", "-t", "menu") }
	// shows waits until the screen holds text and has not changed for half a second.
	shows := func(text string) string {
		t.Helper()
		last := ""
		for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
			now := screen()
			if strings.Contains(now, text) && now == last {
				return now
			}
			last = now
		}
		t.Fatalf("%q does not show: %s", text, last)
		return ""
	}
	open := func(command, closes string) string {
		t.Helper()
		tmux("send-keys", "-t", "menu", "-l", command)
		time.Sleep(700 * time.Millisecond)
		tmux("send-keys", "-t", "menu", "Enter")
		return shows(closes)
	}

	tmux("send-keys", "-t", "menu", "claude --permission-mode default", "Enter")
	shows("manual mode on")

	t.Run("[TC-PDAUTO-466] with the real CLI a prompt goes in, is refused over each open menu with the menu unchanged, and goes in again once it is closed", func(t *testing.T) {
		if _, err := d.send(ctx, target, "The first prompt", true); err != nil {
			t.Fatalf("the first prompt: %v", err)
		}
		shows("❯ The first prompt")
		for _, menu := range []struct{ command, closes string }{
			{"/permissions", "esc to close"}, {"/config", "esc to go back"}, {"/help", "esc to close"}, {"/hooks", "esc to close"}, {"/resume", "esc to close"},
		} {
			before := open(menu.command, menu.closes)
			seen, err := target.look(ctx)
			if err != nil {
				t.Fatal(err)
			}
			_ = os.WriteFile(r.log, nil, 0o600)
			_, err = d.send(ctx, target, "Typed over "+menu.command, true)
			code, message := "ok", ""
			if err != nil {
				code, message = codeOf(err)
			}
			after := screen()
			calls, _ := os.ReadFile(r.log)
			typed := strings.Contains(string(calls), "paste-buffer") || strings.Contains(string(calls), "send-keys")
			t.Logf("%s reads %s; the prompt: %s (%s); typed %v; the menu changed %v", menu.command, seen.state(), code, message, typed, after != before)
			if code != "NOT_READY" || typed || after != before {
				t.Errorf("%s: %s, typed %v, the screen before:\n%s\nafter:\n%s", menu.command, code, typed, before, after)
			}
			for tries := 0; tries < 3 && !strings.Contains(screen(), "manual mode on"); tries++ {
				tmux("send-keys", "-t", "menu", "Escape")
				time.Sleep(700 * time.Millisecond)
			}
			shows("manual mode on")
		}
		if _, err := d.send(ctx, target, "The last prompt", true); err != nil {
			t.Fatalf("after the menus were closed: %v\n%s", err, screen())
		}
		shows("❯ The last prompt")
	})
}
