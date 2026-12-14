package cli

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const reportAgent = "/opt/pdmux/bin/pdmux-agent"

// reporterIn is a reporter whose whole world is a temporary home: no real
// settings file, environment variable or CLI is read.
func reporterIn(t *testing.T, versions map[string]string) (*HookReporter, string) {
	t.Helper()
	home := t.TempDir()
	return &HookReporter{
		Executable: reportAgent,
		Home:       home,
		Getenv:     func(string) string { return "" },
	}, home
}

// look is a reading with the versions the agent's own look at the installed
// CLIs found; a program with no entry was not found or gave no version.
func look(t *testing.T, r *HookReporter, versions map[string]string) protocol.HookState {
	t.Helper()
	found := protocol.NewAiPrograms()
	for id, version := range versions {
		program := protocol.NewAiProgram()
		program.ID = id
		if version != "" {
			v := version
			program.Version = &v
		}
		found.Programs = append(found.Programs, program)
	}
	return r.Look(t.Context(), &found)
}

func install(t *testing.T, home string, version string, provider string) {
	t.Helper()
	deps := Deps{Executable: reportAgent, Home: home, Env: map[string]string{}, CLIVersion: func(string) string { return version }, Stdout: &strings.Builder{}, Stderr: &strings.Builder{}}
	if code := Main(t.Context(), []string{"hooks", "install", "--provider", provider, "--no-statusline"}, deps); code != 0 {
		t.Fatalf("install %s: exit %d", provider, code)
	}
}

func programOf(t *testing.T, state protocol.HookState, id string) protocol.HookProgram {
	t.Helper()
	for _, program := range state.Programs {
		if program.ID == id {
			return program
		}
	}
	t.Fatalf("no %s in %+v", id, state.Programs)
	return protocol.HookProgram{}
}

func counts(p protocol.HookProgram) string {
	if p.Found == nil || p.Expected == nil {
		return "none"
	}
	return strings.Join([]string{itoa(*p.Found), itoa(*p.Expected)}, "/")
}

func itoa(n int) string { return string(rune('0'+n/10)) + string(rune('0'+n%10)) }

func TestHookReportStates(t *testing.T) {
	t.Run("[TC-PDAGENT-192] each state, read from a temporary home", func(t *testing.T) {
		versions := map[string]string{"claude": "2.1.346", "codex": "0.175.0"}
		reporter, home := reporterIn(t, versions)
		before := look(t, reporter, versions)
		for _, id := range []string{"claude", "codex", "opencode"} {
			if got := programOf(t, before, id).State; got != HookAbsent {
				t.Errorf("%s with no settings file: %s, want absent", id, got)
			}
		}
		if got := counts(programOf(t, before, "claude")); got != "00/10" {
			t.Errorf("an absent claude counts %s, want 00/10", got)
		}
		if opencode := programOf(t, before, "opencode"); opencode.Found != nil || opencode.Expected != nil {
			t.Errorf("opencode has one plugin file, not events: %+v", opencode)
		}

		install(t, home, "2.1.346", "claude")
		install(t, home, "0.175.0", "codex")
		install(t, home, "", "opencode")
		installed := look(t, reporter, versions)
		for _, id := range []string{"claude", "codex", "opencode"} {
			if got := programOf(t, installed, id).State; got != HookInstalled {
				t.Errorf("%s after install: %s, want installed", id, got)
			}
		}

		// One event taken out of claude's settings leaves it partial, 9 of 10.
		path := filepath.Join(home, ".claude", "settings.json")
		data, _ := os.ReadFile(path)
		mangled := strings.Replace(string(data), `"SessionEnd"`, `"SessionEndGone"`, 1)
		if mangled == string(data) {
			t.Fatal("the fixture has no SessionEnd to remove")
		}
		if err := os.WriteFile(path, []byte(mangled), 0o600); err != nil {
			t.Fatal(err)
		}
		partial := programOf(t, look(t, reporter, versions), "claude")
		if partial.State != HookPartial || counts(partial) != "09/10" {
			t.Errorf("claude with one event missing: %s %s", partial.State, counts(partial))
		}

		// A settings file that is not JSON cannot be read: unknown, not absent.
		if err := os.WriteFile(path, []byte("{ not json"), 0o600); err != nil {
			t.Fatal(err)
		}
		unreadable := programOf(t, look(t, reporter, versions), "claude")
		if unreadable.State != HookUnknown || unreadable.Found != nil || unreadable.Expected != nil {
			t.Errorf("claude with a broken file: %+v", unreadable)
		}

		// A settings file with only somebody else's hooks has none of ours: absent, 0 of 10.
		if err := os.WriteFile(path, []byte(`{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"notify-send done"}]}]}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		others := programOf(t, look(t, reporter, versions), "claude")
		if others.State != HookAbsent || counts(others) != "00/10" {
			t.Errorf("claude with only somebody else's hooks: %s %s", others.State, counts(others))
		}

		// A file of that name that is somebody else's plugin is not ours.
		plugin := filepath.Join(home, ".config", "opencode", "plugins", "pdmux-activity.js")
		if err := os.WriteFile(plugin, []byte("// mine\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := programOf(t, look(t, reporter, versions), "opencode").State; got != HookAbsent {
			t.Errorf("opencode with somebody else's file: %s", got)
		}
	})

	t.Run("[TC-PDAGENT-193] the events expected follow the CLI's version, and the version is reported", func(t *testing.T) {
		versions := map[string]string{"claude": "2.1.77"}
		reporter, home := reporterIn(t, versions)
		install(t, home, "2.1.77", "claude")
		old := programOf(t, look(t, reporter, versions), "claude")
		if old.State != HookInstalled || counts(old) != "08/08" || old.Version == nil || *old.Version != "2.1.77" {
			t.Fatalf("claude 2.1.77 installed with its eight events: %+v %s", old, counts(old))
		}
		// The CLI was updated; no settings file moved. The new events are missing.
		versions["claude"] = "2.1.346"
		updated := programOf(t, look(t, reporter, versions), "claude")
		if updated.State != HookPartial || counts(updated) != "08/10" {
			t.Fatalf("claude 2.1.346 with the old install: %s %s", updated.State, counts(updated))
		}
		// No version in the agent's look of the installed CLIs: an install that
		// has hooks is not "installed" when the events it should have depend on
		// the version. It is unknown, with no counts and no version.
		versions["claude"] = ""
		none := programOf(t, look(t, reporter, versions), "claude")
		if none.State != HookUnknown || none.Version != nil || none.Found != nil || none.Expected != nil {
			t.Fatalf("no version: %+v", none)
		}
		// With no hook of ours at all, that does not depend on the version.
		if err := os.Remove(filepath.Join(home, ".claude", "settings.json")); err != nil {
			t.Fatal(err)
		}
		gone := programOf(t, look(t, reporter, versions), "claude")
		if gone.State != HookAbsent || gone.Expected != nil {
			t.Fatalf("no file and no version: %+v", gone)
		}
	})

	t.Run("[TC-PDAGENT-194] the report says what `hooks status` says, from the same reader", func(t *testing.T) {
		versions := map[string]string{"claude": "2.1.346"}
		reporter, home := reporterIn(t, versions)
		install(t, home, "2.1.346", "claude")
		for _, drop := range []bool{false, true} {
			if drop {
				path := filepath.Join(home, ".claude", "settings.json")
				data, _ := os.ReadFile(path)
				if err := os.WriteFile(path, []byte(strings.Replace(string(data), `"Stop"`, `"Stopped"`, 1)), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			var out strings.Builder
			Main(t.Context(), []string{"hooks", "status", "--provider", "claude"}, Deps{
				Stdout: &out, Stderr: &strings.Builder{}, Home: home, Executable: reportAgent,
				Env: map[string]string{}, CLIVersion: func(string) string { return "2.1.346" },
			})
			program := programOf(t, look(t, reporter, versions), "claude")
			line := out.String()
			switch program.State {
			case HookInstalled:
				if !strings.Contains(line, "installed") || strings.Contains(line, "partial") {
					t.Errorf("status %q, report installed", line)
				}
			case HookPartial:
				if !strings.Contains(line, "partial (9 of 10 events)") || counts(program) != "09/10" {
					t.Errorf("status %q, report %s", line, counts(program))
				}
			default:
				t.Errorf("unexpected state %s", program.State)
			}
		}
	})

	t.Run("[TC-PDAGENT-195] a look writes nothing, and the stamp moves only when a settings file does", func(t *testing.T) {
		versions := map[string]string{"claude": "2.1.346"}
		reporter, home := reporterIn(t, versions)
		stamp := reporter.Stamp()
		look(t, reporter, versions)
		look(t, reporter, versions)
		if entries, _ := os.ReadDir(home); len(entries) != 0 {
			t.Fatalf("a look created files in the home: %v", entries)
		}
		if reporter.Stamp() != stamp {
			t.Fatal("the stamp moved with nothing changed")
		}
		install(t, home, "2.1.346", "claude")
		created := reporter.Stamp()
		if created == stamp {
			t.Fatal("the stamp did not move when the settings file appeared")
		}
		path := filepath.Join(home, ".claude", "settings.json")
		before, _ := os.ReadFile(path)
		info, _ := os.Stat(path)
		look(t, reporter, versions)
		after, _ := os.ReadFile(path)
		afterInfo, _ := os.Stat(path)
		if string(before) != string(after) || !info.ModTime().Equal(afterInfo.ModTime()) {
			t.Fatal("a look changed the settings file")
		}
		if reporter.Stamp() != created {
			t.Fatal("a look moved the stamp")
		}
		if err := os.WriteFile(path, append(before, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
		if reporter.Stamp() == created {
			t.Fatal("the stamp did not move when the file's size did")
		}
	})
}

func TestHookSettingsLimits(t *testing.T) {
	versions := map[string]string{"claude": "2.1.346"}
	claudeOf := func(t *testing.T, reporter *HookReporter) protocol.HookProgram {
		t.Helper()
		return programOf(t, look(t, reporter, versions), "claude")
	}
	withTimeout := func(t *testing.T, what string, fn func()) {
		t.Helper()
		done := make(chan struct{})
		go func() { defer close(done); fn() }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("%s hung the reader", what)
		}
	}

	t.Run("[TC-PDAGENT-194] a FIFO in the settings path is unknown and does not hang the loop", func(t *testing.T) {
		reporter, home := reporterIn(t, versions)
		path := filepath.Join(home, ".claude", "settings.json")
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := syscall.Mkfifo(path, 0o600); err != nil {
			t.Skipf("no FIFOs here: %v", err)
		}
		withTimeout(t, "a FIFO", func() {
			if got := claudeOf(t, reporter); got.State != HookUnknown || got.Found != nil {
				t.Errorf("claude behind a FIFO: %+v", got)
			}
		})
		// A writer that is there and has written a valid file's worth: the
		// handle is still not a regular file, whatever it yields.
		writer, err := os.OpenFile(path, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer writer.Close()
		if _, err := writer.WriteString("{}"); err != nil {
			t.Fatal(err)
		}
		withTimeout(t, "a FIFO with a writer", func() {
			if got := claudeOf(t, reporter); got.State != HookUnknown {
				t.Errorf("claude behind a FIFO that holds valid JSON: %+v", got)
			}
		})
	})

	t.Run("[TC-PDAGENT-194] a settings file over 1 MiB is unknown, one at the cap is read", func(t *testing.T) {
		reporter, home := reporterIn(t, versions)
		path := filepath.Join(home, ".claude", "settings.json")
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		pad := func(n int) []byte {
			head := `{"pad":"`
			tail := `"}`
			return []byte(head + strings.Repeat("a", n-len(head)-len(tail)) + tail)
		}
		if err := os.WriteFile(path, pad(maxSettingsBytes+1), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := claudeOf(t, reporter); got.State != HookUnknown {
			t.Errorf("a file of 1 MiB + 1 byte: %+v", got)
		}
		if err := os.WriteFile(path, pad(maxSettingsBytes), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := claudeOf(t, reporter); got.State != HookAbsent {
			t.Errorf("a file of exactly 1 MiB with none of our hooks: %+v", got)
		}
	})

	t.Run("[TC-PDAGENT-194] a file the account cannot read is unknown, not absent", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root reads everything")
		}
		reporter, home := reporterIn(t, versions)
		path := filepath.Join(home, ".claude", "settings.json")
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("{}"), 0o000); err != nil {
			t.Fatal(err)
		}
		if got := claudeOf(t, reporter); got.State != HookUnknown {
			t.Errorf("claude behind a mode 000 file: %+v", got)
		}
	})

	t.Run("[TC-PDAGENT-194] a symlink is followed as `hooks status` follows it, and must lead to a regular file", func(t *testing.T) {
		reporter, home := reporterIn(t, versions)
		install(t, home, "2.1.346", "claude")
		real := filepath.Join(home, ".claude", "settings.json")
		moved := filepath.Join(home, "dotfiles-settings.json")
		if err := os.Rename(real, moved); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(moved, real); err != nil {
			t.Fatal(err)
		}
		if got := claudeOf(t, reporter); got.State != HookInstalled {
			t.Errorf("a symlink to our settings: %+v", got)
		}
		var status strings.Builder
		Main(t.Context(), []string{"hooks", "status", "--provider", "claude"}, Deps{
			Stdout: &status, Stderr: &strings.Builder{}, Home: home, Executable: reportAgent,
			Env: map[string]string{}, CLIVersion: func(string) string { return "2.1.346" },
		})
		if !strings.Contains(status.String(), "installed") {
			t.Errorf("hooks status through the same symlink: %q", status.String())
		}
		// A link to a directory is not a regular file; a dangling link is absent.
		for name, target := range map[string]string{"directory": home, "dangling": filepath.Join(home, "nowhere")} {
			if err := os.Remove(real); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, real); err != nil {
				t.Fatal(err)
			}
			want := map[string]string{"directory": HookUnknown, "dangling": HookAbsent}[name]
			if got := claudeOf(t, reporter); got.State != want {
				t.Errorf("a %s symlink: %s, want %s", name, got.State, want)
			}
		}
	})
}

func TestHookReportUsesTheInstalledProgramsLook(t *testing.T) {
	t.Run("[TC-PDAGENT-193] a CLI only a login shell's PATH holds gives its version to the report", func(t *testing.T) {
		// The CLI sits in a directory the service's PATH does not have, as one
		// installed through a node version manager does. The version comes through
		// the agent's own look (activity.FindInstalled), as it does in production.
		cliDir := t.TempDir()
		script := "#!/bin/sh\necho '2.1.346 (Claude Code)'\n"
		if err := os.WriteFile(filepath.Join(cliDir, "claude"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", "/usr/bin:/bin")
		installed := activity.FindInstalled(t.Context(), activity.Builtin(), activity.InstallOptions{
			Shell: "/bin/sh",
			LoginPath: func(context.Context, string, []string) (string, bool) {
				return cliDir + ":/usr/bin:/bin", true
			},
		})
		reporter, home := reporterIn(t, nil)
		// An install made for an older Claude Code: its eight events, no more.
		install(t, home, "2.1.77", "claude")

		got := programOf(t, reporter.Look(t.Context(), &installed), "claude")
		if got.Version == nil || *got.Version != "2.1.346" {
			t.Fatalf("the version in the report: %+v", got.Version)
		}
		if got.State != HookPartial || counts(got) != "08/10" {
			t.Fatalf("an old install under claude 2.1.346 reads %s %s, want partial 08/10", got.State, counts(got))
		}

		// The look found no version: the state is unknown, never installed.
		for _, noLook := range []*protocol.AiPrograms{nil, {Programs: []protocol.AiProgram{{ID: "claude"}}}} {
			blind := programOf(t, reporter.Look(t.Context(), noLook), "claude")
			if blind.State != HookUnknown {
				t.Fatalf("claude with no version in the look: %+v", blind)
			}
		}
	})
}
