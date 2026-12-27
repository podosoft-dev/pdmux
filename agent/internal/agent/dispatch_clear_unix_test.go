//go:build linux || darwin

package agent

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
)

// shellSession is a real shell in a real session, and what a person does in it.
type shellSession struct {
	target dispatchTarget
	// types writes as the person at the terminal does.
	types  func(text string)
	screen func() string
}

// shellCase is a shell with the prompt it is given, and half a command left at it: what
// was typed there, with the keys a person pressed around it.
type shellCase struct {
	name, shell string
	args, env   []string
	// half is typed before the start; ran is the file it would write if it ran.
	half string
}

// startedLine is the command a start of these specs types.
const startedLine = "claude --model opus --permission-mode default"

// openShell opens c in a tmux session or a native one, with a folder of its own.
func openShell(t *testing.T, backend, root string, c shellCase) shellSession {
	t.Helper()
	if _, err := exec.LookPath(c.shell); err != nil {
		t.Skipf("%s is not on this host", c.shell)
	}
	binary, err := exec.LookPath("tmux")
	if err != nil && backend == "tmux" {
		t.Skip("tmux is required for this test")
	}
	// No history file: bash writes it as it ends, which may be while the folder is removed.
	env := append([]string{"HOME=" + root, "HISTFILE=", "PATH=" + root + ":" + os.Getenv("PATH"), "TERM=xterm-256color", "LANG=C.UTF-8", "LD_LIBRARY_PATH=" + os.Getenv("LD_LIBRARY_PATH")}, c.env...)
	argv := append([]string{"env", "-i"}, append(append(env, c.shell), c.args...)...)
	observer := activity.NewObserver(activity.Options{})
	if backend == "tmux" {
		socket, wrapper := filepath.Join(root, "s"), filepath.Join(root, "tmux")
		if err := os.WriteFile(wrapper, []byte(fmt.Sprintf("#!/bin/sh\nexec %q -S %q -f /dev/null \"$@\"\n", binary, socket)), 0o755); err != nil {
			t.Fatal(err)
		}
		run := func(args ...string) string {
			output, err := exec.Command(wrapper, args...).CombinedOutput()
			if err != nil {
				t.Fatalf("tmux %q: %v %s", args, err, output)
			}
			return string(output)
		}
		t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
		id := strings.TrimSpace(run(append([]string{"new-session", "-d", "-P", "-F", "#{session_id}", "-x", "80", "-y", "12"}, argv...)...))
		return shellSession{
			target: tmuxDispatch{tmux: wrapper, observer: observer, snapshot: activity.Snapshot, profiles: observer.Profiles(), id: id, buffer: "clear"},
			types:  func(text string) { run("send-keys", "-t", id, "-l", text) },
			screen: func() string { return run("capture-pane", "-p", "-S", "-", "-t", id) },
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	done, dir := make(chan struct{}), t.TempDir()
	go func() {
		defer close(done)
		_ = nativeSession.Serve(ctx, dir, "0.1.0-spec", func(cols, rows int, _ string) (nativeSession.Process, error) {
			return term.Spawn(term.Spec{File: argv[0], Args: argv[1:], Cols: cols, Rows: rows, Dir: root})
		})
	}()
	client := &nativeSession.Client{Root: dir, Version: "0.1.0-spec"}
	waitUntil(t, "the engine", func() bool {
		_, err := client.Request(ctx, nativeSession.Request{Action: "ping"})
		return err == nil
	})
	view, err := client.Attach(ctx, nativeSession.Request{Action: "create", Name: "clear", Cols: 80, Rows: 12})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = client.Request(ctx, nativeSession.Request{Action: "terminate", ID: view.Info.ID})
		view.Close()
		cancel()
		<-done
	})
	return shellSession{
		target: nativeDispatch{client: client, observer: observer, id: view.Info.ID},
		types: func(text string) {
			if err := view.Send(nativeSession.Request{Action: "input", Data: text}); err != nil {
				t.Fatal(err)
			}
		},
		screen: func() string {
			reply, err := client.Request(ctx, nativeSession.Request{Action: "tail", ID: view.Info.ID})
			if err != nil {
				t.Fatal(err)
			}
			return strings.Join(reply.Lines, "\n")
		},
	}
}

// shellRoot is a folder with a program named claude that writes the words it was run
// with, one run on a line, and one named noise that prints to the terminal for three seconds:
// `noise 0.7 6` prints six times, 0.7 seconds apart.
func shellRoot(t *testing.T) (root string, runs func() []string) {
	t.Helper()
	root, err := os.MkdirTemp("/tmp", "pdmux-clear-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	t.Setenv("TMUX", "")
	for _, name := range []string{"claude", "victim"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("#!/bin/sh\necho \""+name+" $*\" >> '"+root+"/runs'\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "noise"), []byte("#!/bin/bash\nfor ((i = 0; i < ${2:-20}; i++)); do sleep ${1:-0.15}; echo noise; done\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return root, func() []string {
		data, _ := os.ReadFile(filepath.Join(root, "runs"))
		return strings.FieldsFunc(string(data), func(r rune) bool { return r == '\n' })
	}
}

// oldBash is whether bash is version 3, the one macOS comes with.
func oldBash(t *testing.T) bool {
	t.Helper()
	said, err := exec.Command("bash", "--version").Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.Contains(string(said), "version 3.")
}

// typeStart starts the CLI in s. The program named claude here ends at once, so a start that
// typed its command answers START_FAILED.
func typeStart(ctx context.Context, s shellSession) (string, string) {
	d := newDispatcher(activity.Builtin())
	d.settleFor = 300 * time.Millisecond
	_, err := d.start(ctx, s.target, "claude", "opus", "", "default", "", startConsent{})
	if err == nil {
		return "ok", ""
	}
	return codeOf(err)
}

// ready waits until the shell in s waits for a command.
func ready(t *testing.T, s shellSession) {
	t.Helper()
	if _, err := openLine(t.Context(), s.target, activity.NewObserver(activity.Options{}), lineWaits); err != nil {
		t.Fatalf("the shell never came to its prompt: %v\n%s", err, s.screen())
	}
}

func TestClearLine(t *testing.T) {
	bash := func(prompt string) []string { return []string{"PS1=" + prompt} }
	norc := []string{"--norc", "--noprofile", "-i"}
	zsh, fish := []string{"-f", "-i"}, []string{"--no-config", "-i"}
	status := `printf '%s $ ' "$?"`
	cases := []shellCase{
		{name: "an empty line", shell: "bash", args: norc, env: bash("$ ")},
		{name: "half a command", shell: "bash", args: norc, env: bash("$ "), half: "victim x "},
		{name: "half a command with the cursor at its start", shell: "bash", args: norc, env: bash("me:~$ "), half: "victim x \x01"},
		{name: "an open quote over two rows", shell: "bash", args: norc, env: bash("$ "), half: "victim 'x\r y"},
		{name: "a loop that is not closed", shell: "bash", args: norc, env: bash("$ "), half: "for i in 1 2; do\rvictim $i\r"},
		{name: "a command longer than the window", shell: "bash", args: norc, env: bash("$ "), half: "victim " + strings.Repeat("word ", 40)},
		{name: "a prompt of two rows", shell: "bash", args: norc, env: bash(`[\w]\n> `), half: "victim x "},
		{name: "a prompt that shows the exit status", shell: "bash", args: norc, env: []string{"PS1=", "PROMPT_COMMAND=" + status}, half: "victim x "},
		{name: "an empty prompt", shell: "bash", args: norc, env: bash(""), half: "victim x "},
		{name: "a history search", shell: "bash", args: norc, env: bash("$ "), half: "victim x\r\x12vict"},
		{name: "a search open over half a command", shell: "bash", args: norc, env: bash("$ "), half: "victim x \x12"},
		{name: "the completions of half a command", shell: "bash", args: norc, env: bash("$ "), half: "victim /us\t\t\t"},
		{name: "an open quote over two rows", shell: "dash", args: []string{"-i"}, env: bash("$ "), half: "victim 'x\r y"},
		{name: "half a command", shell: "dash", args: []string{"-i"}, env: bash("$ "), half: "victim x "},
		{name: "half a command", shell: "zsh", args: []string{"-f", "-i"}, env: bash("%m%# "), half: "victim x "},
		{name: "an empty line", shell: "zsh", args: []string{"-f", "-i"}, env: bash("%m%# ")},
		{name: "a prompt at the right as well", shell: "zsh", args: []string{"-f", "-i"}, env: append(bash("%# "), "RPROMPT=%T"), half: "victim x "},
		{name: "an open quote", shell: "zsh", args: []string{"-f", "-i"}, env: bash("%# "), half: "victim 'x\r y"},
		{name: "a search open over half a command", shell: "zsh", args: zsh, env: bash("%# "), half: "victim x \x12"},
		{name: "a search in the history that shows a longer command", shell: "zsh", args: zsh, env: bash("%# "), half: "victim x y\rvictim \x12vict"},
		{name: "the name of an editor command asked for over half a command", shell: "zsh", args: zsh, env: bash("%# "), half: "victim x \x1bx"},
		{name: "a menu open under half a command", shell: "zsh", args: zsh, env: bash("%# "), half: "victim /us\t\t\t"},
		{name: "a loop that is not closed", shell: "zsh", args: zsh, env: bash("%# "), half: "for i in 1 2; do\rvictim $i\r"},
		{name: "a prompt of three rows and half a command", shell: "zsh", args: zsh, env: bash("\n%d\n> "), half: "victim x "},
		{name: "a prompt of three rows and an empty line", shell: "zsh", args: zsh, env: bash("\n%d\n> ")},
		{name: "a screen full of prompts", shell: "zsh", args: zsh, env: bash("%# "), half: strings.Repeat("\r", 14)},
		{name: "a search open over half a command", shell: "fish", args: fish, half: "victim x \x12"},
		{name: "a menu open under half a command", shell: "fish", args: fish, half: "victim /us\t\t"},
		{name: "a loop that is not closed", shell: "fish", args: fish, half: "for i in 1 2\rvictim $i"},
		{name: "an empty line", shell: "fish", args: []string{"--no-config", "-i"}},
		{name: "half a command", shell: "fish", args: []string{"--no-config", "-i"}, half: "victim x "},
	}
	for _, backend := range []string{"tmux", "native"} {
		for _, c := range cases {
			t.Run("[TC-PDAUTO-543] in a "+backend+" session "+c.shell+" with "+c.name+" runs the CLI's command alone", func(t *testing.T) {
				root, runs := shellRoot(t)
				session := openShell(t, backend, root, c)
				ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
				defer cancel()
				ready(t, session)
				left := len(runs())
				for _, key := range strings.SplitAfter(c.half, "\r") {
					session.types(key)
					time.Sleep(150 * time.Millisecond)
				}
				if strings.Contains(c.name, "history") {
					left++
				}
				code, message := typeStart(ctx, session)
				if c.name == "an empty prompt" && oldBash(t) {
					// Its Ctrl-C shows no ^C, the only sign of a new line under a prompt that
					// draws nothing: the start is refused, and nothing is typed.
					time.Sleep(300 * time.Millisecond)
					if got := runs()[left:]; code != "NOT_SHELL" || len(got) != 0 {
						t.Errorf("%s: %s, ran %q\n%s", code, message, got, session.screen())
					}
					return
				}
				if code != "START_FAILED" {
					t.Fatalf("%s: %s\n%s", code, message, session.screen())
				}
				waitUntil(t, "the command to run", func() bool { return len(runs()) > left })
				if got := runs()[left:]; len(got) != 1 || got[0] != startedLine {
					t.Errorf("ran %q, want %q alone\n%s", got, startedLine, session.screen())
				}
				if first, _, _ := strings.Cut(strings.TrimSpace(c.half), "\r"); c.shell != "fish" && !strings.ContainsAny(first, "\x01\x12\x1b\t") && first != "" && len(first) < 60 && !strings.Contains(session.screen(), first) {
					t.Errorf("the half-typed command is gone from the screen:\n%s", session.screen())
				}
			})
		}
	}
}

// TestClearLineUnderNoise: a background job prints while the line is cleared. Whether the
// start finds a fresh line between two prints is a matter of luck; what it types is not.
func TestClearLineUnderNoise(t *testing.T) {
	prompt := []string{"PS1=$ "}
	for _, backend := range []string{"tmux", "native"} {
		for _, c := range []shellCase{
			{shell: "bash", args: []string{"--norc", "--noprofile", "-i"}, env: prompt},
			{shell: "zsh", args: []string{"-f", "-i"}, env: prompt},
			{shell: "dash", args: []string{"-i"}, env: prompt},
			{shell: "fish", args: []string{"--no-config", "-i"}},
		} {
			t.Run("[TC-PDAUTO-543] in a "+backend+" session "+c.shell+" with a job that prints under half a command runs the CLI's command alone or nothing", func(t *testing.T) {
				root, runs := shellRoot(t)
				s := openShell(t, backend, root, c)
				ready(t, s)
				s.types("noise &\r")
				time.Sleep(200 * time.Millisecond)
				s.types("victim x ")
				time.Sleep(200 * time.Millisecond)
				code, message := typeStart(t.Context(), s)
				t.Logf("%s: %s", code, message)
				time.Sleep(300 * time.Millisecond)
				want := []string{startedLine}
				if code != "START_FAILED" {
					want = nil
				}
				if got := runs(); !slices.Equal(got, want) {
					t.Errorf("%s: ran %q, want %q\n%s", code, got, want, s.screen())
				}
			})
		}
	}
}

// between runs event once, right before the first key or paste it is for.
type between struct {
	dispatchTarget
	beforeKey, beforePaste func()
}

func (b *between) press(ctx context.Context, seen dispatchLook, key string) error {
	if event := b.beforeKey; event != nil {
		b.beforeKey = nil
		event()
	}
	return b.dispatchTarget.press(ctx, seen, key)
}

func (b *between) write(ctx context.Context, seen dispatchLook, text string, paste, guardOutput bool) error {
	if event := b.beforePaste; event != nil && paste {
		b.beforePaste = nil
		event()
	}
	return b.dispatchTarget.write(ctx, seen, text, paste, guardOutput)
}

func (b *between) clear(ctx context.Context) (dispatchLook, error) {
	return clearLine(ctx, b, activity.NewObserver(activity.Options{}), lineWaits)
}

func TestClearLineRefuses(t *testing.T) {
	was := lineWaits
	t.Cleanup(func() { lineWaits = was })
	lineWaits.open, lineWaits.answer = 1500*time.Millisecond, 400*time.Millisecond
	bash := shellCase{shell: "bash", args: []string{"--norc", "--noprofile", "-i"}, env: []string{"PS1=$ "}}
	for _, backend := range []string{"tmux", "native"} {
		open := func(t *testing.T, c shellCase) (shellSession, func() []string) {
			root, runs := shellRoot(t)
			// Says how it ended, so a Ctrl-C that reached it shows.
			slow := "#!/bin/bash\ntrap 'echo interrupted >> \"" + root + "/runs\"; exit' INT\necho slow >> '" + root + "/runs'\nsleep 4\necho finished >> '" + root + "/runs'\n"
			if err := os.WriteFile(filepath.Join(root, "slow"), []byte(slow), 0o755); err != nil {
				t.Fatal(err)
			}
			s := openShell(t, backend, root, c)
			ready(t, s)
			return s, runs
		}
		refused := func(t *testing.T, s shellSession, runs func() []string, want []string, codes ...string) {
			t.Helper()
			code, message := typeStart(t.Context(), s)
			t.Logf("%s: %s", code, message)
			if !slices.Contains(codes, code) {
				t.Errorf("%s, want %v", code, codes)
			}
			if strings.Contains(s.screen(), "--model") {
				t.Errorf("a command was typed:\n%s", s.screen())
			}
			waitUntil(t, fmt.Sprintf("%q to run", want), func() bool { return len(runs()) >= len(want) })
			if got := runs(); !slices.Equal(got, want) {
				t.Errorf("ran %q, want %q", got, want)
			}
		}
		t.Run("[TC-PDAUTO-544] in a "+backend+" session a shell that ignores Ctrl-C gets no command", func(t *testing.T) {
			s, runs := open(t, bash)
			s.types("trap '' INT\r")
			time.Sleep(200 * time.Millisecond)
			s.types("victim x ")
			time.Sleep(200 * time.Millisecond)
			refused(t, s, runs, nil, "NOT_SHELL")
			if !strings.Contains(s.screen(), "$ victim x") {
				t.Errorf("the half-typed command is gone:\n%s", s.screen())
			}
		})
		// What makes the row with the cursor look like a new prompt, or the old one again.
		for _, c := range []struct {
			name, first string
			shellCase
		}{
			{"while a job prints", "trap '' INT; noise 0.7 6 &\r", bash},
			{"while jobs end one after another", "trap '' INT; for i in 1 1.5 2 2.5 3 3.5 4 4.5; do sleep $i & done\r", shellCase{shell: "zsh", args: []string{"-f", "-i"}, env: []string{"PS1=%# "}}},
			{"and has a search open", "trap '' INT\r", shellCase{shell: "zsh", args: []string{"-f", "-i"}, env: []string{"PS1=%# "}}},
		} {
			t.Run("[TC-PDAUTO-543] in a "+backend+" session a "+c.shell+" that ignores Ctrl-C "+c.name+" gets no command", func(t *testing.T) {
				s, runs := open(t, c.shellCase)
				s.types(c.first)
				time.Sleep(300 * time.Millisecond)
				s.types("victim x ")
				if strings.Contains(c.name, "search") {
					s.types("\x12")
				}
				time.Sleep(200 * time.Millisecond)
				refused(t, s, runs, nil, "NOT_SHELL")
			})
		}
		t.Run("[TC-PDAUTO-544] in a "+backend+" session a loop of the shell's own is neither stopped nor typed into", func(t *testing.T) {
			s, runs := open(t, bash)
			// What the loop writes stands where a prompt would.
			s.types("end=$((SECONDS+4)); printf 'working $ '; while [ $SECONDS -lt $end ]; do :; done; victim done\r")
			time.Sleep(300 * time.Millisecond)
			refused(t, s, runs, []string{"victim done"}, "NOT_SHELL")
		})
		t.Run("[TC-PDAUTO-544] in a "+backend+" session a program that started since the look gets no Ctrl-C", func(t *testing.T) {
			s, runs := open(t, bash)
			target := s.target
			s.target = &between{dispatchTarget: target, beforeKey: func() {
				s.types("slow\r")
				waitUntil(t, "the program to start", func() bool { return len(runs()) == 1 })
			}}
			refused(t, s, runs, []string{"slow", "finished"}, "NOT_SHELL", "SEND_FOREGROUND_CHANGED", "SEND_INPUT_CHANGED")
		})
		t.Run("[TC-PDAUTO-544] in a "+backend+" session what a person types after the line was cleared never joins the command", func(t *testing.T) {
			s, runs := open(t, bash)
			target := s.target
			s.target = &between{dispatchTarget: target, beforePaste: func() { s.types("victim "); time.Sleep(200 * time.Millisecond) }}
			if backend == "native" {
				// The session engine counts the keys of a person: that is the end of it.
				refused(t, s, runs, nil, "SEND_INPUT_CHANGED")
				return
			}
			if code, message := typeStart(t.Context(), s); code != "START_FAILED" {
				t.Fatalf("%s: %s", code, message)
			}
			if got := runs(); !slices.Equal(got, []string{startedLine}) {
				t.Errorf("ran %q, want the command alone", got)
			}
		})
		t.Run("[TC-PDAUTO-543] in a "+backend+" session a shell still in its start file finishes it first", func(t *testing.T) {
			root, runs := shellRoot(t)
			rc := filepath.Join(root, "rc")
			if err := os.WriteFile(rc, []byte("PS1='$ '\nfor i in 1 2 3 4; do sleep 0.2; done\nclaude() { command claude \"$@\" after-rc; }\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			s := openShell(t, backend, root, shellCase{shell: "bash", args: []string{"--rcfile", rc, "-i"}})
			waitUntil(t, "the shell to be in front", func() bool {
				seen, err := s.target.look(t.Context())
				return err == nil && emptyShell(seen) == nil
			})
			d := newDispatcher(activity.Builtin())
			seen, err := s.target.clear(t.Context())
			if err == nil {
				if seen, err = d.paste(t.Context(), s.target, seen, "claude", s.target.clear); err == nil {
					err = s.target.write(t.Context(), seen, "\r", false, false)
				}
			}
			if err != nil {
				t.Fatalf("%v\n%s", err, s.screen())
			}
			waitUntil(t, "the command to run", func() bool { return len(runs()) == 1 })
			if got := runs()[0]; got != "claude after-rc" {
				t.Errorf("ran %q: the key ended the start file", got)
			}
		})
	}
}

// anOpenShell is a native session in an engine that answers as it does, with bash at its prompt.
type anOpenShell struct{ nativeDispatch }

func (anOpenShell) look(context.Context) (dispatchLook, error) {
	seen := at("shell", "")
	seen.screen, seen.pgid = activity.Screen{Lines: []string{"$ victim x"}, CursorX: 11}, 1
	return seen, nil
}

func (anOpenShell) ShellAtPrompt(int) (string, bool, bool) { return "bash", true, true }

func TestClearLineInAnOlderEngine(t *testing.T) {
	t.Run("[TC-PDAUTO-544] a session engine that takes no Ctrl-C gets no command, and the answer says what to do", func(t *testing.T) {
		client, sends := standInEngine(t, func() string { return "" })
		shell := anOpenShell{nativeDispatch{client: client, id: standInSession}}
		_, err := clearLine(t.Context(), shell, shell, lineWaits)
		if code, message := codeOf(err); code != "SESSION_ENGINE_UPDATE_REQUIRED" || !strings.Contains(message, "A session opened now") {
			t.Errorf("%s: %s", code, message)
		}
		if len(sends) != 0 {
			t.Errorf("sent %q", <-sends)
		}
	})
}
