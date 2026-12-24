package activity

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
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
	// A folder of its own: a look also tidies the state folder, which is this host's otherwise.
	options := InstallOptions{
		Env: env, StateDir: t.TempDir(),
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
		if got := ParseVersion(sys.Result{Stdout: output}); got != want {
			t.Errorf("[TC-PDAUTO-008] %q -> %q, want %q", output, got, want)
		}
	}
	if got := ParseVersion(sys.Result{Stderr: "tool 1.2.3"}); got != "1.2.3" {
		t.Errorf("[TC-PDAUTO-008] a version on stderr -> %q", got)
	}
}

func TestInstalledPinned(t *testing.T) {
	t.Run("[TC-PDAUTO-824] the version that is reported is the one a workflow starts", func(t *testing.T) {
		dir := t.TempDir()
		for name, text := range map[string]string{"own/claude": "1.0.0", "set/claude": "2.1.100"} {
			path := filepath.Join(dir, name)
			_ = os.MkdirAll(filepath.Dir(path), 0o755)
			if err := os.WriteFile(path, []byte("#!/bin/sh\necho "+text+"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		look := func(pinned string) string {
			got := FindInstalled(context.Background(), Builtin(), InstallOptions{
				Env: os.Environ(), StateDir: t.TempDir(),
				LoginPath: func(context.Context, string, []string) (string, bool) { return filepath.Join(dir, "own"), true },
				Pinned:    func(string) string { return pinned },
			})
			for _, one := range got.Programs {
				if one.ID == "claude" && one.Version != nil {
					return *one.Version
				}
			}
			return ""
		}
		if set, gone, none := look(filepath.Join(dir, "set/claude")), look(filepath.Join(dir, "gone/claude")), look(""); set != "2.1.100" || gone != "1.0.0" || none != "1.0.0" {
			t.Errorf("set %q, gone %q, none %q", set, gone, none)
		}
	})
}
