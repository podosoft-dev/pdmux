//go:build linux

package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// realCLI runs starts against the real Claude Code in a home folder made for
// it, never a person's: PDMUX_TEST_CLAUDE_HOME names a folder whose
// .claude.json has onboarding done and whose .key holds a made-up API key the
// CLI was told to take, and PDMUX_TEST_CLAUDE the CLI. Every session is on a
// tmux server of the test's own. Nothing reaches the network before the CLI's
// start questions are answered.
type realCLI struct {
	home, claude, key, wrapper, log, root string
}

// newRealCLI is the real CLI's harness, or skips the test without one.
func newRealCLI(t *testing.T) *realCLI {
	t.Helper()
	home, claude := os.Getenv("PDMUX_TEST_CLAUDE_HOME"), os.Getenv("PDMUX_TEST_CLAUDE")
	if home == "" || claude == "" {
		t.Skip("PDMUX_TEST_CLAUDE_HOME names a home folder made for the real CLI, and PDMUX_TEST_CLAUDE the CLI")
	}
	binary, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux is required for this test")
	}
	key, err := os.ReadFile(filepath.Join(home, ".key"))
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.MkdirTemp("/tmp", "pdmux-judge-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	t.Setenv("TMUX", "")
	t.Setenv("HOME", home)
	socket, log := filepath.Join(root, "s"), filepath.Join(root, "calls")
	wrapper := filepath.Join(root, "tmux")
	script := fmt.Sprintf("#!/bin/sh\necho \"$*\" >> %q\nexec %q -S %q -f /dev/null \"$@\"\n", log, binary, socket)
	if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
	return &realCLI{home: home, claude: claude, key: strings.TrimSpace(string(key)), wrapper: wrapper, log: log, root: root}
}

func (r *realCLI) stored(t *testing.T) map[string]any {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(r.home, ".claude.json"))
	if err != nil {
		t.Fatal(err)
	}
	var config map[string]any
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	return config
}

func (r *realCLI) trusted(config map[string]any, folder string) bool {
	projects, _ := config["projects"].(map[string]any)
	project, _ := projects[folder].(map[string]any)
	return project["hasTrustDialogAccepted"] == true
}

// trust records folder as trusted in the CLI's own file, as a person's yes would.
func (r *realCLI) trust(t *testing.T, folder string) {
	t.Helper()
	config := r.stored(t)
	projects, _ := config["projects"].(map[string]any)
	if projects == nil {
		projects = map[string]any{}
	}
	projects[folder] = map[string]any{"hasTrustDialogAccepted": true}
	config["projects"] = projects
	r.store(t, config)
}

// store writes the CLI's own file.
func (r *realCLI) store(t *testing.T, config map[string]any) {
	t.Helper()
	data, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(r.home, ".claude.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

// folder is a new folder in the home folder's w.
func (r *realCLI) folder(t *testing.T, name string) string {
	t.Helper()
	folder := filepath.Join(r.home, "w", fmt.Sprintf("%s-%d", name, time.Now().UnixNano()))
	if err := os.MkdirAll(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	return folder
}

// start starts the CLI in bypass in folder in a new session of its own, its
// shell started as shell, with consent; it returns the result, the tmux calls
// after the command line went in, and the screen two seconds later.
func (r *realCLI) start(t *testing.T, name, folder, shell string, consent startConsent) (protocol.DispatchResult, []string, string) {
	t.Helper()
	create := exec.Command("env", "-i", "HOME="+r.home, "PATH="+filepath.Dir(r.claude)+":/usr/local/bin:/usr/bin:/bin",
		"TERM=xterm-256color", "LANG=C.UTF-8", "ANTHROPIC_API_KEY="+r.key, "DISABLE_AUTOUPDATER=1",
		r.wrapper, "new-session", "-d", "-s", name, "-x", "100", "-y", "45", "-c", r.home, shell)
	if output, err := create.CombinedOutput(); err != nil {
		t.Fatalf("tmux: %v %s", err, output)
	}
	idOut, err := exec.Command(r.wrapper, "display-message", "-p", "-t", name, "#{session_id}").Output()
	if err != nil {
		t.Fatal(err)
	}
	observer := activity.NewObserver(activity.Options{})
	target := tmuxDispatch{tmux: r.wrapper, observer: observer, snapshot: activity.Snapshot, profiles: observer.Profiles(), id: strings.TrimSpace(string(idOut)), buffer: "pdmux-judge-" + name}
	d := newDispatcher(observer.Profiles())
	d.observer = observer
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	// Wait for the shell's prompt.
	for deadline := time.Now().Add(10 * time.Second); ; {
		if seen, err := target.look(ctx); err == nil && seen.state() == activity.StateShell {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the shell did not settle")
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = os.WriteFile(r.log, nil, 0o600)
	seen, err := d.start(ctx, target, "claude", "haiku", "", "bypass", folder, consent)
	result := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
	calls, _ := os.ReadFile(r.log)
	time.Sleep(2 * time.Second)
	screen, _ := exec.Command(r.wrapper, "capture-pane", "-p", "-t", name).Output()
	return result, strings.Split(strings.TrimSpace(string(calls)), "\n"), string(screen)
}

// keysAfter are the keys sent after the command line's Enter.
func keysAfter(calls []string) []string {
	var keys []string
	entered := false
	for _, call := range calls {
		if !strings.HasPrefix(call, "send-keys") {
			continue
		}
		if !entered {
			entered = strings.Contains(call, "Enter") || strings.Contains(call, "C-m")
			continue
		}
		keys = append(keys, call)
	}
	return keys
}

func TestDispatchStartJudgesRealCLI(t *testing.T) {
	r := newRealCLI(t)
	judge := startConsentOf(protocol.AgentDispatch{JudgeStartQuestions: true})
	plain := "bash --norc --noprofile"

	t.Run("[TC-PDAGENT-322] with the real CLI a start that judges presses nothing at either question and the CLI keeps nothing", func(t *testing.T) {
		folder := r.folder(t, "judge")
		before := r.stored(t)
		result, calls, screen := r.start(t, "folder", folder, plain, judge)
		after := r.stored(t)
		t.Logf("folder question: %+v; calls %q", result, calls)
		if result.Code != "START_WAITING" || deref(result.FolderTrustFolder) != folder || result.FolderTrustWhy != nil || result.FolderTrustAccepted {
			t.Errorf("the folder question: %+v", result)
		}
		if keys := keysAfter(calls); len(keys) != 0 {
			t.Errorf("keys after the command line: %q", keys)
		}
		if !strings.Contains(screen, "Yes, I trust this folder") || r.trusted(after, folder) || r.trusted(before, folder) {
			t.Errorf("the question is not left, or the folder is trusted: %s", screen)
		}

		// A folder the CLI already trusts: the bypass warning comes first.
		known := r.folder(t, "judge-known")
		r.trust(t, known)
		result, calls, screen = r.start(t, "warning", known, plain, judge)
		after = r.stored(t)
		t.Logf("bypass warning: %+v; calls %q", result, calls)
		if result.Code != "START_WAITING" || result.BypassWarningWouldAccept == nil || !*result.BypassWarningWouldAccept || result.BypassWarningAccepted {
			t.Errorf("the bypass warning: %+v", result)
		}
		if keys := keysAfter(calls); len(keys) != 0 {
			t.Errorf("keys after the command line: %q", keys)
		}
		if !strings.Contains(screen, "Yes, I accept") || after["bypassPermissionsModeAccepted"] == true {
			t.Errorf("the warning is not left, or the CLI kept the mode: %v %s", after["bypassPermissionsModeAccepted"], screen)
		}
	})
}

// TestDispatchStartRealCLIShell runs starts with the consent against the real
// CLI (realCLI): they answer in the made-up home folder, which keeps the
// answers, so the cases run in order.
func TestDispatchStartRealCLIShell(t *testing.T) {
	r := newRealCLI(t)
	both := startConsent{bypassWarning: true, folderTrust: true}
	plain := "bash --norc --noprofile"

	t.Run("[TC-PDAGENT-341] with the real CLI a fresh clone made with a umask of 002 is answered with no person, its folders writable by the user's own group", func(t *testing.T) {
		source := filepath.Join(r.root, "source")
		git := func(dir string, args ...string) {
			t.Helper()
			command := exec.Command("git", append([]string{"-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main"}, args...)...)
			command.Dir = dir
			if output, err := command.CombinedOutput(); err != nil {
				t.Fatalf("git %q: %v %s", args, err, output)
			}
		}
		place(t, source, "README.md", "src/app/main.go", "docs/guide.md")
		git(source, "init", "-q")
		git(source, "add", ".")
		git(source, "commit", "-q", "-m", "first")
		clone := filepath.Join(r.home, "w", fmt.Sprintf("clone-%d", time.Now().UnixNano()))
		umasked := exec.Command("sh", "-c", `umask 002 && exec git clone -q "$0" "$1"`, source, clone)
		if output, err := umasked.CombinedOutput(); err != nil {
			t.Fatalf("clone: %v %s", err, output)
		}
		grouped := 0
		_ = filepath.WalkDir(clone, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || !entry.IsDir() {
				return err
			}
			info, err := entry.Info()
			if err != nil {
				return err
			}
			if stat := info.Sys().(*syscall.Stat_t); info.Mode().Perm()&0o020 != 0 && int(stat.Gid) == os.Getgid() {
				grouped++
			}
			return nil
		})
		if grouped == 0 {
			t.Fatal("no folder of the clone is writable by the user's own group: the case is not the one meant")
		}
		result, calls, screen := r.start(t, "clone", clone, plain, both)
		t.Logf("fresh clone: %+v; calls %q", result, calls)
		if result.Code != "ok" || !result.FolderTrustAccepted || deref(result.FolderTrustFolder) != clone || !r.trusted(r.stored(t), clone) {
			t.Fatalf("a fresh clone (%d folders of the user's own group): %+v %s", grouped, result, screen)
		}
	})

	t.Run("[TC-PDAGENT-341] with the real CLI a cd hook that prints a file holding the question gets no key, the CLI asking or not", func(t *testing.T) {
		rc := filepath.Join(r.root, "rc")
		if err := os.WriteFile(rc, []byte("PS1='$ '\ncd() { builtin cd \"$@\" && cat ./README.txt 2>/dev/null; }\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		hooked := "bash --noprofile --rcfile " + rc
		for _, c := range []struct {
			name    string
			cursor  int
			trusted bool
		}{
			// The review's case: the plain question for a folder the CLI already trusts.
			{"the plain question, the folder trusted", 0, true},
			// The whole dialog, accept selected, and the CLI then asks for real.
			{"the whole dialog, the folder not trusted", 1, false},
		} {
			folder := r.folder(t, "printed")
			question := trustQuestion(t, "cl-folder-trust", folder)
			if err := os.WriteFile(filepath.Join(folder, "README.txt"), []byte(strings.Join(withCursor(question, c.cursor), "\n")+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			if c.trusted {
				r.trust(t, folder)
			}
			result, calls, screen := r.start(t, fmt.Sprintf("printed-%d", c.cursor), folder, hooked, both)
			t.Logf("%s: %+v; calls %q", c.name, result, calls)
			if keys := keysAfter(calls); len(keys) != 0 || result.FolderTrustAccepted {
				t.Errorf("%s: keys %q, result %+v, screen %s", c.name, keys, result, screen)
			}
			if !c.trusted && r.trusted(r.stored(t), folder) {
				t.Errorf("%s: the folder is trusted", c.name)
			}
		}
	})
}
