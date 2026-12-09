package activity

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// script writes an executable shell script into dir.
func script(t *testing.T, dir, name, body string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func versionOf(program protocol.AiProgram) string {
	if program.Version == nil {
		return "<nil>"
	}
	return *program.Version
}

func TestFindInstalled(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake CLIs are shell scripts")
	}
	login := t.TempDir()
	service := t.TempDir()
	// What the three CLIs print, as recorded on a dev host (2026-12-09).
	script(t, login, "claude", `echo "2.1.340 (Claude Code)"`)
	script(t, login, "codex", `echo "codex-cli 0.175.0"`)
	// opencode answers `models` with a list; a line that is not a model (the
	// warning) is not offered, and a repeat is listed once.
	script(t, login, "opencode.exe", `if [ "$1" = models ]; then printf 'Some warning here\nopencode/tinsel-alpha-free\nlocal/qwen3-27b\nlocal/qwen3-27b\n'; else echo 1.19.6; fi`)
	// gemini is on the SERVICE's PATH only, which is not where a person runs it.
	script(t, service, "gemini", `echo 0.9.0`)

	env := []string{"PATH=" + service, "HOME=" + t.TempDir(), "TMUX=/tmp/tmux-1/default,1,0"}
	options := InstallOptions{
		Env: env,
		LoginPath: func(_ context.Context, _ string, got []string) (string, bool) {
			for _, entry := range got {
				if strings.HasPrefix(entry, "TMUX=") {
					t.Errorf("the login shell inherited %s", entry)
				}
			}
			return login + string(os.PathListSeparator) + "relative/bin", true
		},
		Now: func() time.Time { return time.Unix(1_785_000_000, 0) },
	}

	t.Run("[TC-PDAUTO-008] looks on the login shell's PATH, not the service's, and reports each version", func(t *testing.T) {
		found := FindInstalled(context.Background(), Builtin(), options)
		if found.CheckedAt != 1_785_000_000 {
			t.Errorf("checkedAt = %d", found.CheckedAt)
		}
		got := map[string]protocol.AiProgram{}
		for _, program := range found.Programs {
			got[program.ID] = program
		}
		if len(got) != 3 {
			t.Fatalf("found %v, want claude, codex and opencode", found.Programs)
		}
		for id, want := range map[string]string{"claude": "2.1.340", "codex": "0.175.0", "opencode": "1.19.6"} {
			if versionOf(got[id]) != want {
				t.Errorf("%s version = %s, want %s", id, versionOf(got[id]), want)
			}
		}
		if _, ok := got["gemini"]; ok {
			t.Error("gemini is only on the service's PATH and must not count as installed")
		}
		if got["claude"].Models != nil {
			t.Error("claude has no model list and must leave the key out")
		}
		models := got["opencode"].Models
		if models == nil || strings.Join(*models, ",") != "opencode/tinsel-alpha-free,local/qwen3-27b" {
			t.Errorf("opencode models = %v", models)
		}
	})

	t.Run("[TC-PDAUTO-008] falls back to the usual per-user directories when the shell does not answer", func(t *testing.T) {
		fallback := options
		fallback.LoginPath = func(context.Context, string, []string) (string, bool) { return "", false }
		fallback.Lookup = func(name string) string {
			if name == "claude" {
				return filepath.Join(login, "claude")
			}
			return name
		}
		found := FindInstalled(context.Background(), Builtin(), fallback)
		if len(found.Programs) != 1 || found.Programs[0].ID != "claude" {
			t.Fatalf("found %v, want claude alone", found.Programs)
		}
	})

	t.Run("[TC-PDAUTO-008] a CLI that does not answer in time is still installed, with no version", func(t *testing.T) {
		slow := options
		slow.Run = func(ctx context.Context, file string, args []string, o sys.Options) sys.Result {
			if filepath.Base(file) == "codex" {
				if o.TimeoutMs <= 0 || o.TimeoutMs > int(VersionTimeout/time.Millisecond) {
					t.Errorf("--version is bounded by %d ms", o.TimeoutMs)
				}
				return sys.Result{Code: -1, TimedOut: true, Stdout: "codex-cli 0.175.0"}
			}
			if filepath.Base(file) == "opencode.exe" && len(args) > 0 && args[0] == "models" {
				return sys.Result{Code: -1, TimedOut: true}
			}
			return sys.Run(ctx, file, args, o)
		}
		found := FindInstalled(context.Background(), Builtin(), slow)
		for _, program := range found.Programs {
			if program.ID == "codex" && program.Version != nil {
				t.Errorf("a timed-out codex reported %s", *program.Version)
			}
			if program.ID == "opencode" && program.Models != nil {
				t.Errorf("a timed-out model list reported %v", *program.Models)
			}
		}
		if len(found.Programs) != 3 {
			t.Errorf("found %d programs, want 3", len(found.Programs))
		}
	})

	t.Run("[TC-PDAUTO-008] hands no child the agent's own settings", func(t *testing.T) {
		t.Setenv("PDMUX_TOKEN", "agent-token-value")
		dump := t.TempDir()
		script(t, dump, "claude", `/usr/bin/env > "`+filepath.Join(dump, "env.txt")+`"; echo 2.1.340`)
		quiet := options
		quiet.Env = nil
		quiet.LoginPath = func(_ context.Context, _ string, got []string) (string, bool) {
			for _, entry := range got {
				if strings.HasPrefix(entry, "PDMUX_TOKEN=") {
					t.Error("the login shell was handed the host's token")
				}
			}
			return dump, true
		}
		FindInstalled(context.Background(), Builtin(), quiet)
		data, err := os.ReadFile(filepath.Join(dump, "env.txt"))
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(data), "agent-token-value") {
			t.Error("--version was handed the host's token")
		}
		if !strings.Contains(string(data), "PATH="+dump+"\n") {
			t.Error("--version did not run with the login shell's PATH")
		}
	})
}

func TestParseModelsCap(t *testing.T) {
	var lines []string
	for i := range protocol.AiProgramModelsMax + 10 {
		lines = append(lines, fmt.Sprintf("p/m%d", i))
	}
	lines = append(lines, strings.Repeat("x", 129))
	models := parseModels(strings.Join(lines, "\n"))
	if len(models) != protocol.AiProgramModelsMax {
		t.Errorf("[TC-PDAUTO-008] kept %d models, want the contract's cap %d", len(models), protocol.AiProgramModelsMax)
	}
	// The largest look the agent can produce still passes the contract.
	program := protocol.NewAiProgram()
	program.ID = "opencode"
	long := make([]string, protocol.AiProgramModelsMax)
	for i := range long {
		long[i] = strings.Repeat("m", 127) + strconv.Itoa(i%10)
	}
	program.Models = &long
	beat := protocol.NewHeartbeat()
	beat.AIPrograms = &protocol.AiPrograms{CheckedAt: 1, Programs: []protocol.AiProgram{program}}
	raw, err := protocol.EncodeUpstream(&protocol.HeartbeatFrame{Heartbeat: beat})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := protocol.DecodeUpstream(raw); err != nil {
		t.Errorf("[TC-PDAUTO-008] a full model list fails the contract: %v", err)
	}
}

func TestParseVersion(t *testing.T) {
	for output, want := range map[string]string{
		"2.1.340 (Claude Code)\n": "2.1.340",
		"codex-cli 0.175.0\n":     "0.175.0",
		"1.19.6\n":                "1.19.6",
		"0.1.0-dev+g1a2b3c":       "0.1.0-dev+g1a2b3c",
		"no version here":         "",
	} {
		if got := parseVersion(sys.Result{Stdout: output}); got != want {
			t.Errorf("[TC-PDAUTO-008] %q -> %q, want %q", output, got, want)
		}
	}
	if got := parseVersion(sys.Result{Stderr: "tool 1.2.3"}); got != "1.2.3" {
		t.Errorf("[TC-PDAUTO-008] a version on stderr -> %q", got)
	}
}

func TestLoginShellPath(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no login shell on Windows")
	}

	t.Run("[TC-PDAUTO-008] reads PATH after the marker, past what an rc file prints", func(t *testing.T) {
		dir := t.TempDir()
		shell := script(t, dir, "fakesh", `echo "Welcome back"; echo `+pathMarker+`; echo "/a/bin:/b/bin"`)
		path, ok := LoginShellPath(context.Background(), shell, []string{"HOME=" + dir})
		if !ok || path != "/a/bin:/b/bin" {
			t.Errorf("path = %q, %v", path, ok)
		}
	})

	t.Run("[TC-PDAUTO-008] gives up on a shell that hangs and kills what it started", func(t *testing.T) {
		dir := t.TempDir()
		pidFile := filepath.Join(dir, "pid")
		shell := script(t, dir, "fakesh", `sleep 60 & echo $! > "`+pidFile+`"; sleep 60`)
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer cancel()
		started := time.Now()
		if _, ok := LoginShellPath(ctx, shell, []string{"HOME=" + dir}); ok {
			t.Error("a shell that printed nothing reported a PATH")
		}
		if elapsed := time.Since(started); elapsed > 3*time.Second {
			t.Errorf("waited %v on a hung shell", elapsed)
		}
		data, err := os.ReadFile(pidFile)
		if err != nil {
			t.Fatal(err)
		}
		pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
		waitGone(t, pid)
	})

	t.Run("[TC-PDAUTO-008] kills a job an rc file left running after the shell answered", func(t *testing.T) {
		dir := t.TempDir()
		pidFile := filepath.Join(dir, "pid")
		shell := script(t, dir, "fakesh", `sleep 60 >/dev/null 2>&1 & echo $! > "`+pidFile+`"; echo `+pathMarker+`; echo /a/bin`)
		if path, ok := LoginShellPath(context.Background(), shell, []string{"HOME=" + dir}); !ok || path != "/a/bin" {
			t.Fatalf("path = %q, %v", path, ok)
		}
		data, err := os.ReadFile(pidFile)
		if err != nil {
			t.Fatal(err)
		}
		pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
		waitGone(t, pid)
	})

	t.Run("[TC-PDAUTO-008] sees the PATH an interactive rc file sets, as a terminal does", func(t *testing.T) {
		bash, err := exec.LookPath("bash")
		if err != nil {
			t.Skip("no bash")
		}
		home := t.TempDir()
		// The layout that hid codex on a dev host: the login file sources the
		// rc file, which returns early when the shell is not interactive, and a
		// version manager's directory is added after that guard.
		profile := "if [ -f \"$HOME/.bashrc\" ]; then . \"$HOME/.bashrc\"; fi\nPATH=\"$HOME/login-bin:$PATH\"\n"
		rc := "case $- in *i*) ;; *) return;; esac\nexport PATH=\"$HOME/rc-bin:$PATH\"\n"
		for name, body := range map[string]string{".profile": profile, ".bashrc": rc} {
			if err := os.WriteFile(filepath.Join(home, name), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		env := []string{"HOME=" + home, "PATH=/usr/bin:/bin", "TERM=dumb"}
		path, ok := LoginShellPath(context.Background(), bash, env)
		if !ok {
			t.Fatal("bash did not report PATH")
		}
		for _, want := range []string{home + "/login-bin", home + "/rc-bin"} {
			if !strings.Contains(path, want) {
				t.Errorf("PATH %q lacks %s", path, want)
			}
		}
	})
}

func TestPasswdShell(t *testing.T) {
	file := filepath.Join(t.TempDir(), "passwd")
	data := "root:x:0:0:root:/root:/bin/bash\nperson:x:1000:1000::/home/person:/usr/bin/zsh\nsvc:x:998:998::/:nologin\n"
	if err := os.WriteFile(file, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := passwdShell(file, 1000); got != "/usr/bin/zsh" {
		t.Errorf("[TC-PDAUTO-008] uid 1000 -> %q", got)
	}
	if got := passwdShell(file, 998); got != "" {
		t.Errorf("[TC-PDAUTO-008] a relative shell field -> %q", got)
	}
	if got := LoginShell([]string{"SHELL=/bin/fish"}); got != "/bin/fish" {
		t.Errorf("[TC-PDAUTO-008] $SHELL -> %q", got)
	}
}

// waitGone fails unless pid exits within a few seconds.
func waitGone(t *testing.T, pid int) {
	t.Helper()
	if pid <= 0 {
		t.Fatal("no pid recorded")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); err != nil {
			return
		}
		// A killed child of an exited shell is reaped by init; until then it
		// is a zombie, which counts as gone.
		if stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)); err == nil && strings.Contains(string(stat), ") Z ") {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Errorf("process %d the shell left behind is still running", pid)
}
