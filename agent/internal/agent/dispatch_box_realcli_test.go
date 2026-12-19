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

// realPane is a tmux session of realCLI's server with a shell in it, and the
// dispatch into it.
type realPane struct {
	t          *testing.T
	r          *realCLI
	name       string
	target     tmuxDispatch
	dispatcher dispatcher
}

// openPane opens a session in a folder of its own. The CLI there is told to find
// its model where nobody listens, so a prompt that goes in ends in an error and asks
// no model anything.
func (r *realCLI) openPane(t *testing.T, name string, env ...string) *realPane {
	t.Helper()
	folder := r.folder(t, name)
	r.trust(t, folder)
	args := append([]string{"-i", "HOME=" + r.home, "PATH=" + filepath.Dir(r.claude) + ":/usr/local/bin:/usr/bin:/bin",
		"TERM=xterm-256color", "LANG=C.UTF-8", "ANTHROPIC_API_KEY=" + r.key, "ANTHROPIC_BASE_URL=http://127.0.0.1:9", "CLAUDE_CODE_MAX_RETRIES=0",
		"DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"}, env...)
	args = append(args, r.wrapper, "new-session", "-d", "-s", name, "-x", "100", "-y", "45", "-c", folder, "bash --norc --noprofile")
	if output, err := exec.Command("env", args...).CombinedOutput(); err != nil {
		t.Fatalf("tmux: %v %s", err, output)
	}
	observer := activity.NewObserver(activity.Options{})
	p := &realPane{t: t, r: r, name: name, dispatcher: newDispatcher(observer.Profiles())}
	p.dispatcher.observer = observer
	p.target = tmuxDispatch{tmux: r.wrapper, observer: observer, snapshot: activity.Snapshot, profiles: observer.Profiles(), id: strings.TrimSpace(p.tmux("display-message", "-p", "-t", name, "#{session_id}")), buffer: "pdmux-" + name}
	return p
}

func (p *realPane) tmux(args ...string) string {
	p.t.Helper()
	output, err := exec.Command(p.r.wrapper, args...).CombinedOutput()
	if err != nil {
		p.t.Fatalf("tmux %q: %v %s", args, err, output)
	}
	return string(output)
}

func (p *realPane) screen() string { return p.tmux("capture-pane", "-p", "-t", p.name) }

// shows waits until the screen holds text and has not changed for half a second.
func (p *realPane) shows(text string) string {
	p.t.Helper()
	last := ""
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(500 * time.Millisecond) {
		now := p.screen()
		if strings.Contains(now, text) && now == last {
			return now
		}
		last = now
	}
	p.t.Fatalf("%q does not show: %s", text, last)
	return ""
}

func (p *realPane) keys(keys ...string) {
	p.t.Helper()
	p.tmux(append([]string{"send-keys", "-t", p.name}, keys...)...)
}

// types types text as a person does, and then waits for the CLI to draw it.
func (p *realPane) types(text string) {
	p.t.Helper()
	p.keys("-l", text)
	time.Sleep(700 * time.Millisecond)
}

// open gives the CLI a command that opens a menu, and waits for its last row.
func (p *realPane) open(command, closes string) string {
	p.t.Helper()
	p.types(command)
	p.keys("Enter")
	return p.shows(closes)
}

// refused dispatches over what is on the screen and wants code, no key and no paste
// in tmux, and the screen as it was.
func (p *realPane) refused(what, code string, dispatch func(context.Context) error) {
	p.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	before := p.screen()
	seen, err := p.target.look(ctx)
	if err != nil {
		p.t.Fatal(err)
	}
	_ = os.WriteFile(p.r.log, nil, 0o600)
	got, message := "ok", ""
	if err := dispatch(ctx); err != nil {
		got, message = codeOf(err)
	}
	after := p.screen()
	calls, _ := os.ReadFile(p.r.log)
	typed := strings.Contains(string(calls), "paste-buffer") || strings.Contains(string(calls), "send-keys")
	p.t.Logf("%s reads %s; the answer: %s (%s); typed %v; the screen changed %v", what, seen.state(), got, message, typed, after != before)
	if got != code || typed || after != before {
		p.t.Errorf("%s: %s, want %s; typed %v; the screen before:\n%s\nafter:\n%s", what, got, code, typed, before, after)
	}
}

// send dispatches a prompt and gives the dispatch's error.
func (p *realPane) send(text string, submit bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err := p.dispatcher.send(ctx, p.target, text, submit)
	return err
}

// TestDispatchIntoAnOpenMenuRealCLI sends prompts to the real CLI (realCLI) with
// and without a menu open in it.
func TestDispatchIntoAnOpenMenuRealCLI(t *testing.T) {
	p := newRealCLI(t).openPane(t, "menu")
	p.keys("claude --permission-mode default", "Enter")
	p.shows("manual mode on")

	t.Run("[TC-PDAUTO-466] with the real CLI a prompt goes in, is refused over each open menu with the menu unchanged, and goes in again once it is closed", func(t *testing.T) {
		if err := p.send("The first prompt", true); err != nil {
			t.Fatalf("the first prompt: %v", err)
		}
		p.shows("❯ The first prompt")
		for _, menu := range []struct{ command, closes string }{
			{"/permissions", "esc to close"}, {"/config", "esc to go back"}, {"/help", "esc to close"}, {"/hooks", "esc to close"}, {"/resume", "esc to close"},
		} {
			p.open(menu.command, menu.closes)
			p.refused(menu.command, "NOT_READY", func(ctx context.Context) error {
				_, err := p.dispatcher.send(ctx, p.target, "Typed over "+menu.command, true)
				return err
			})
			p.closed()
		}
		if err := p.send("The last prompt", true); err != nil {
			t.Fatalf("after the menus were closed: %v\n%s", err, p.screen())
		}
		p.shows("❯ The last prompt")
	})
}

// closed presses Escape until the input box is back.
func (p *realPane) closed() {
	p.t.Helper()
	for tries := 0; tries < 3 && !strings.Contains(p.screen(), "manual mode on"); tries++ {
		p.keys("Escape")
		time.Sleep(700 * time.Millisecond)
	}
	p.shows("manual mode on")
}

// TestDispatchOverATextRealCLI sends prompts to the real CLI while a person's text
// stands in its input box with the cursor at its start, in a dark and a light theme.
func TestDispatchOverATextRealCLI(t *testing.T) {
	r := newRealCLI(t)
	home := r.stored(t)
	t.Cleanup(func() { r.store(t, home) })
	for _, theme := range []string{"dark", "light"} {
		config := r.stored(t)
		config["theme"], config["numStartups"] = theme, 1
		r.store(t, config)
		p := r.openPane(t, "text-"+theme)
		p.keys("claude --permission-mode default", "Enter")
		p.shows("manual mode on")
		send := func(ctx context.Context) error {
			_, err := p.dispatcher.send(ctx, p.target, "Typed over a text", true)
			return err
		}

		t.Run("[TC-PDAUTO-469] with the real CLI, "+theme+" theme: a text with the cursor at its start is left alone, and over the CLI's hint the prompt goes in", func(t *testing.T) {
			for _, text := range []string{"half a thought", "x", "/zzz"} {
				p.types(text)
				p.keys("Home")
				time.Sleep(500 * time.Millisecond)
				p.refused("the text "+text, "NOT_READY", send)
				p.keys("C-e")
				p.keys("C-u")
				time.Sleep(500 * time.Millisecond)
			}
			if err := p.send("The first prompt", true); err != nil {
				t.Fatalf("over an empty box: %v\n%s", err, p.screen())
			}
			p.shows("❯\u00a0Send a message to try again")
			if err := p.send("The second prompt", true); err != nil {
				t.Fatalf("over the hint: %v\n%s", err, p.screen())
			}
			p.shows("❯ The second prompt")
		})

		t.Run("[TC-PDAUTO-471] with the real CLI, "+theme+" theme: a prompt goes into the box of a session with a name", func(t *testing.T) {
			p.open("/rename build the thing", " build the thing")
			if err := p.send("A prompt by name", true); err != nil {
				t.Fatalf("%v\n%s", err, p.screen())
			}
			p.shows("❯ A prompt by name")
		})

		t.Run("[TC-PDAUTO-472] with the real CLI, "+theme+" theme: no key of a workflow goes into a menu a person opened", func(t *testing.T) {
			for _, menu := range []string{"/model", "/theme", "/effort", "/rewind"} {
				p.open(menu, "esc to cancel")
				p.refused(menu, "NOT_WAITING", func(ctx context.Context) error {
					_, err := p.dispatcher.keysAsked(ctx, p.target, []string{"2", "enter"}, "", false, "claude", "")
					return err
				})
				p.closed()
			}
		})

		t.Run("[TC-PDAUTO-470] with the real CLI, "+theme+" theme: nothing goes into its list of agents, and a prompt goes in after it", func(t *testing.T) {
			// The list starts a service of the CLI's in the made-up home.
			t.Cleanup(func() {
				stop := exec.Command(r.claude, "daemon", "stop", "--any")
				stop.Env = []string{"HOME=" + r.home, "PATH=/usr/bin:/bin", "ANTHROPIC_API_KEY=" + r.key, "ANTHROPIC_BASE_URL=http://127.0.0.1:9"}
				output, err := stop.CombinedOutput()
				t.Logf("claude daemon stop: %v %s", err, output)
			})
			p.keys("Left")
			p.shows("describe a task for a new session")
			p.refused("the list of agents", "NOT_READY", send)
			p.keys("Escape")
			p.shows("manual mode on")
			if err := p.send("The last prompt", true); err != nil {
				t.Fatalf("after the list was closed: %v\n%s", err, p.screen())
			}
			p.shows("❯ The last prompt")
		})
	}
}

// TestDispatchOverATextRealCodex is the same for Codex: PDMUX_TEST_CODEX names the
// CLI, and PDMUX_TEST_CODEX_HOME a CODEX_HOME made for it, whose provider is an address
// where nobody listens.
func TestDispatchOverATextRealCodex(t *testing.T) {
	codex, home := os.Getenv("PDMUX_TEST_CODEX"), os.Getenv("PDMUX_TEST_CODEX_HOME")
	if codex == "" || home == "" {
		t.Skip("PDMUX_TEST_CODEX names the real Codex, and PDMUX_TEST_CODEX_HOME a CODEX_HOME made for it")
	}
	p := newRealCLI(t).openPane(t, "codex", "CODEX_HOME="+home, "LAB_KEY=made-up")
	p.keys("cd "+os.Getenv("PDMUX_TEST_CODEX_FOLDER")+" && "+codex, "Enter")
	p.shows("Ask Codex to do anything")

	t.Run("[TC-PDAUTO-469] with the real Codex a text with the cursor at its start is left alone, and over the hint the prompt goes in", func(t *testing.T) {
		send := func(ctx context.Context) error {
			_, err := p.dispatcher.send(ctx, p.target, "Typed over a text", true)
			return err
		}
		p.types("half a thought")
		p.keys("Home")
		time.Sleep(500 * time.Millisecond)
		p.refused("a text", "NOT_READY", send)
		p.keys("End")
		p.keys("C-u")
		time.Sleep(500 * time.Millisecond)
		p.types("/zzz")
		p.keys("Enter")
		p.shows("Unrecognized command")
		p.refused("an unknown command", "NOT_READY", send)
		p.keys("End")
		p.keys("C-u")
		p.shows("Ask Codex to do anything")
		if err := p.send("The first prompt", true); err != nil {
			t.Fatalf("over the hint: %v\n%s", err, p.screen())
		}
		p.shows("› The first prompt")
	})
}
