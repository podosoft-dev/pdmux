package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func runHooks(t *testing.T, home, executable string, argv ...string) (string, int) {
	t.Helper()
	var out, errOut bytes.Buffer
	code := Main(t.Context(), append([]string{"hooks"}, argv...), Deps{
		Stdout: &out, Stderr: &errOut, Home: home, Executable: executable, Env: map[string]string{},
	})
	return out.String() + errOut.String(), code
}

func TestHooksInstall(t *testing.T) {
	const agent = "/opt/pdmux/bin/pdmux-agent"
	// A person's settings: their own keys in their own order, and somebody
	// else's hook on an event pdmux also uses.
	const original = `{
  "theme": "dark",
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "notify-send done" }
        ]
      }
    ]
  },
  "model": "opus"
}
`

	t.Run("[TC-PDAUTO-010] install adds only its own entries, keeps the rest in order, and uninstall gives the file back", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		// WriteFile applies the umask, so the fixture would be 0600 under
		// `umask 077` and the assertion below would test the umask, not the
		// install keeping the mode (#49).
		if err := os.WriteFile(file, []byte(original), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(file, 0o644); err != nil {
			t.Fatal(err)
		}
		if out, code := runHooks(t, home, agent, "install", "--provider", "claude"); code != 0 || !strings.Contains(out, "installed") {
			t.Fatalf("install: %d %s", code, out)
		}
		data, _ := os.ReadFile(file)
		text := string(data)
		if strings.Index(text, `"theme"`) > strings.Index(text, `"hooks"`) || strings.Index(text, `"hooks"`) > strings.Index(text, `"model"`) {
			t.Fatalf("keys reordered:\n%s", text)
		}
		var settings struct {
			Hooks map[string][]struct {
				Hooks []struct {
					Command string `json:"command"`
					Timeout int    `json:"timeout"`
				} `json:"hooks"`
			} `json:"hooks"`
		}
		if err := json.Unmarshal(data, &settings); err != nil {
			t.Fatal(err)
		}
		for _, event := range hookEvents["claude"] {
			groups := settings.Hooks[event]
			if len(groups) == 0 || groups[len(groups)-1].Hooks[0].Command != "'"+agent+"' hook claude" {
				t.Fatalf("%s: %+v", event, groups)
			}
		}
		if stop := settings.Hooks["Stop"]; len(stop) != 2 || stop[0].Hooks[0].Command != "notify-send done" {
			t.Fatalf("the other hook on Stop: %+v", stop)
		}
		if info, _ := os.Stat(file); info.Mode().Perm() != 0o644 {
			t.Fatalf("mode became %v", info.Mode().Perm())
		}
		if out, _ := runHooks(t, home, agent, "status", "--provider", "claude"); !strings.Contains(out, "installed") || strings.Contains(out, "not installed") {
			t.Fatalf("status: %s", out)
		}

		// Again: nothing to do. From another path: replaced, not doubled.
		if out, _ := runHooks(t, home, agent, "install", "--provider", "claude"); !strings.Contains(out, "unchanged") {
			t.Fatalf("second install: %s", out)
		}
		moved := "/home/user/.local/bin/pdmux-agent"
		runHooks(t, home, moved, "install", "--provider", "claude")
		data, _ = os.ReadFile(file)
		if strings.Count(string(data), "hook claude") != len(hookEvents["claude"]) || strings.Contains(string(data), agent) {
			t.Fatalf("reinstall from another path:\n%s", data)
		}

		if out, code := runHooks(t, home, moved, "uninstall", "--provider", "claude"); code != 0 || !strings.Contains(out, "removed") {
			t.Fatalf("uninstall: %d %s", code, out)
		}
		data, _ = os.ReadFile(file)
		var got, want any
		_ = json.Unmarshal(data, &got)
		_ = json.Unmarshal([]byte(original), &want)
		if gotJSON, _ := json.Marshal(got); string(gotJSON) != string(mustJSON(want)) {
			t.Fatalf("uninstall left\n%s", data)
		}
	})

	t.Run("[TC-PDAGENT-159] settings linked from elsewhere in the CLI's folder stay a link, and the file it points to is written", func(t *testing.T) {
		home := t.TempDir()
		target := filepath.Join(home, ".claude", "shared", "claude-settings.json")
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte(original), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(target, 0o644); err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(home, ".claude", "settings.json")
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, file); err != nil {
			t.Fatal(err)
		}
		if out, code := runHooks(t, home, agent, "install", "--provider", "claude"); code != 0 {
			t.Fatalf("install: %d %s", code, out)
		}
		assertLink := func(t *testing.T, link, target string) {
			t.Helper()
			info, err := os.Lstat(link)
			if err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatalf("%s is no longer a link: %v %v", link, info.Mode(), err)
			}
			if dest, _ := os.Readlink(link); dest != target {
				t.Fatalf("the link now points to %q", dest)
			}
		}
		assertLink(t, file, target)
		data, _ := os.ReadFile(target)
		if !strings.Contains(string(data), "hook claude") || !strings.Contains(string(data), "usage statusline") {
			t.Fatalf("the target was not written:\n%s", data)
		}
		if info, _ := os.Stat(target); info.Mode().Perm() != 0o644 {
			t.Fatalf("the target's mode became %v", info.Mode().Perm())
		}
		if out, code := runHooks(t, home, agent, "uninstall", "--provider", "claude"); code != 0 {
			t.Fatalf("uninstall: %d %s", code, out)
		}
		assertLink(t, file, target)
		data, _ = os.ReadFile(target)
		var got, want any
		_ = json.Unmarshal(data, &got)
		_ = json.Unmarshal([]byte(original), &want)
		if gotJSON, _ := json.Marshal(got); string(gotJSON) != string(mustJSON(want)) {
			t.Fatalf("uninstall did not give the target back:\n%s", data)
		}

		// A dangling link is written through to the path it names.
		missing := filepath.Join(home, ".claude", "other", "settings.json")
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(missing, file); err != nil {
			t.Fatal(err)
		}
		if out, code := runHooks(t, home, agent, "install", "--provider", "claude"); code != 0 {
			t.Fatalf("install through a dangling link: %d %s", code, out)
		}
		assertLink(t, file, missing)
		if data, err := os.ReadFile(missing); err != nil || !strings.Contains(string(data), "hook claude") {
			t.Fatalf("the dangling target: %v", err)
		}
	})

	t.Run("[TC-PDAGENT-160] --no-statusline installs the hooks and leaves the status line exactly as it was", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		const own = `{"statusLine": {"type": "command", "command": "my-status --short", "padding": 1}}`
		if err := os.WriteFile(file, []byte(own), 0o600); err != nil {
			t.Fatal(err)
		}
		out, code := runHooks(t, home, agent, "install", "--provider", "claude", "--no-statusline", "--dry-run")
		if code != 0 || !strings.Contains(out, "statusline would be left as it is") || strings.Contains(out, "would be wrapped") {
			t.Fatalf("dry run: %d %s", code, out)
		}
		if out, code = runHooks(t, home, agent, "install", "--provider", "claude", "--no-statusline"); code != 0 || !strings.Contains(out, "statusline left as it is") {
			t.Fatalf("install: %d %s", code, out)
		}
		data, _ := os.ReadFile(file)
		var settings struct {
			StatusLine json.RawMessage `json:"statusLine"`
			Hooks      map[string]any  `json:"hooks"`
		}
		if err := json.Unmarshal(data, &settings); err != nil {
			t.Fatal(err)
		}
		var gotLine, wantLine any
		_ = json.Unmarshal(settings.StatusLine, &gotLine)
		_ = json.Unmarshal([]byte(`{"type": "command", "command": "my-status --short", "padding": 1}`), &wantLine)
		if string(mustJSON(gotLine)) != string(mustJSON(wantLine)) || len(settings.Hooks) != len(hookEvents["claude"]) {
			t.Fatalf("settings after install:\n%s", data)
		}
		if _, err := os.Stat(statuslineStorePath(file)); !os.IsNotExist(err) {
			t.Fatalf("a store file was written: %v", err)
		}
		// Without the flag, the same install wraps it.
		if out, _ := runHooks(t, home, agent, "install", "--provider", "claude", "--dry-run"); !strings.Contains(out, "statusline would be wrapped") {
			t.Fatalf("without the flag: %s", out)
		}
	})

	t.Run("[TC-PDAUTO-010] a file install created is removed again, and one it cannot read is left alone", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".codex", "hooks.json")
		runHooks(t, home, agent, "install", "--provider", "codex")
		if out, _ := runHooks(t, home, agent, "status", "--provider", "codex"); !strings.Contains(out, "/hooks") {
			t.Fatalf("codex status does not say it needs trust: %s", out)
		}
		runHooks(t, home, agent, "uninstall", "--provider", "codex")
		if _, err := os.Stat(file); !os.IsNotExist(err) {
			t.Fatalf("uninstall left %s", file)
		}
		_ = os.MkdirAll(filepath.Dir(file), 0o755)
		_ = os.WriteFile(file, []byte("{ not json"), 0o644)
		if _, code := runHooks(t, home, agent, "install", "--provider", "codex"); code == 0 {
			t.Fatal("rewrote a file it could not parse")
		}
		if data, _ := os.ReadFile(file); string(data) != "{ not json" {
			t.Fatalf("changed an unreadable file: %s", data)
		}
	})

	t.Run("[TC-PDAUTO-010] --dry-run prints the result and writes nothing; --project writes the project's file", func(t *testing.T) {
		home, project := t.TempDir(), t.TempDir()
		out, code := runHooks(t, home, agent, "install", "--provider", "claude", "--project", project, "--dry-run")
		if code != 0 || !strings.Contains(out, "would be installed") || !strings.Contains(out, "hook claude") {
			t.Fatalf("dry run: %d %s", code, out)
		}
		if _, err := os.Stat(filepath.Join(project, ".claude", "settings.local.json")); !os.IsNotExist(err) {
			t.Fatal("dry run wrote the file")
		}
		runHooks(t, home, agent, "install", "--provider", "claude", "--project", project)
		if _, err := os.Stat(filepath.Join(project, ".claude", "settings.local.json")); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(home, ".claude", "settings.json")); !os.IsNotExist(err) {
			t.Fatal("--project wrote the person's own settings")
		}
	})

	t.Run("[TC-PDAUTO-010] the opencode plugin is written and removed only when it is ours", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".config", "opencode", "plugins", "pdmux-activity.js")
		runHooks(t, home, agent, "install", "--provider", "opencode")
		data, err := os.ReadFile(file)
		if err != nil || !strings.HasPrefix(string(data), opencodePluginMarker) || !strings.Contains(string(data), `"`+agent+`"`) {
			t.Fatalf("plugin: %v\n%s", err, data)
		}
		runHooks(t, home, agent, "uninstall", "--provider", "opencode")
		if _, err := os.Stat(file); !os.IsNotExist(err) {
			t.Fatal("plugin not removed")
		}
		_ = os.MkdirAll(filepath.Dir(file), 0o755)
		_ = os.WriteFile(file, []byte("export const Mine = async () => ({});\n"), 0o644)
		if _, code := runHooks(t, home, agent, "uninstall", "--provider", "opencode"); code == 0 {
			t.Fatal("removed a plugin it did not write")
		}
		if _, err := os.Stat(file); err != nil {
			t.Fatal("deleted somebody's plugin")
		}
	})

	t.Run("[TC-PDAUTO-009] the hook a CLI runs prints nothing and never fails, whatever it is given", func(t *testing.T) {
		for _, argv := range [][]string{{"hook"}, {"hook", "claude", "not json"}, {"hook", "nobody", "{}"}, {"hook", "claude", `{"hook_event_name":"Stop"}`}} {
			var out, errOut bytes.Buffer
			code := Main(t.Context(), argv, Deps{Stdout: &out, Stderr: &errOut, Env: map[string]string{}, Stdin: strings.NewReader("")})
			if code != 0 || out.Len() != 0 || errOut.Len() != 0 {
				t.Fatalf("%q: %d %q %q", argv, code, out.String(), errOut.String())
			}
		}
	})
}

func mustJSON(value any) []byte {
	data, _ := json.Marshal(value)
	return data
}

// runHooksFor runs `hooks` with the Claude Code version the command finds.
func runHooksFor(t *testing.T, home, executable, version string, argv ...string) string {
	t.Helper()
	var out, errOut bytes.Buffer
	code := Main(t.Context(), append([]string{"hooks"}, argv...), Deps{
		Stdout: &out, Stderr: &errOut, Home: home, Executable: executable, Env: map[string]string{},
		CLIVersion: func(string) string { return version },
	})
	if code != 0 {
		t.Fatalf("hooks %v: %d %s%s", argv, code, out.String(), errOut.String())
	}
	return out.String()
}

// claudeHookEvents are the events of a settings file that run this agent.
func claudeHookEvents(t *testing.T, file string) map[string]int {
	t.Helper()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var settings struct {
		Hooks map[string][]struct {
			Hooks []struct {
				Command string `json:"command"`
			} `json:"hooks"`
		} `json:"hooks"`
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		t.Fatal(err)
	}
	ours := map[string]int{}
	for event, groups := range settings.Hooks {
		for _, group := range groups {
			for _, hook := range group.Hooks {
				if strings.HasSuffix(hook.Command, " hook claude") {
					ours[event]++
				}
			}
		}
	}
	return ours
}

func TestGatedHookEvents(t *testing.T) {
	const agent = "/opt/pdmux/bin/pdmux-agent"

	t.Run("[TC-PDAGENT-169] Interrupt and StopFailure go in only for a Claude Code that knows them, and come out again for one that does not", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.local.json")
		// A person's own Interrupt hook, which is never ours to take out.
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(`{"hooks":{"Interrupt":[{"hooks":[{"type":"command","command":"notify-send stopped"}]}]}}`+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		// In a project, whose settings file is the only place: for the account this version gets a folder.
		runHooksFor(t, home, agent, "2.1.346", "install", "--provider", "claude", "--project", home)
		got := claudeHookEvents(t, file)
		if got["Interrupt"] != 1 || got["StopFailure"] != 1 || got["PostToolUseFailure"] != 1 || len(got) != len(hookEvents["claude"])+3 {
			t.Fatalf("2.1.346 got %v, want the %d events and Interrupt, StopFailure and PostToolUseFailure", got, len(hookEvents["claude"]))
		}
		// Between the two versions: StopFailure only, and the reason is printed.
		out := runHooksFor(t, home, agent, "2.1.300", "install", "--provider", "claude", "--project", home)
		got = claudeHookEvents(t, file)
		if got["Interrupt"] != 0 || got["StopFailure"] != 1 || !strings.Contains(out, "left out Interrupt (from 2.1.335): found 2.1.300") {
			t.Fatalf("2.1.300 got %v, printed %q", got, out)
		}
		// Not found: neither, and the person's own Interrupt hook stays.
		out = runHooksFor(t, home, agent, "", "install", "--provider", "claude", "--project", home)
		got = claudeHookEvents(t, file)
		if got["Interrupt"] != 0 || got["StopFailure"] != 0 || got["PostToolUseFailure"] != 0 || len(got) != len(hookEvents["claude"]) || !strings.Contains(out, "no claude on PATH answered --version") {
			t.Fatalf("no CLI got %v, printed %q", got, out)
		}
		if data, _ := os.ReadFile(file); !strings.Contains(string(data), "notify-send stopped") {
			t.Fatalf("the person's own Interrupt hook went:\n%s", data)
		}
		// Uninstall takes out every entry of ours, gated or not.
		runHooksFor(t, home, agent, "2.1.346", "install", "--provider", "claude", "--project", home)
		runHooksFor(t, home, agent, "", "uninstall", "--provider", "claude", "--project", home)
		if got = claudeHookEvents(t, file); len(got) != 0 {
			t.Fatalf("uninstall left %v", got)
		}
	})

	t.Run("[TC-PDAGENT-206] PostToolUseFailure goes in from Claude Code 2.1.119, so a failed tool call reaches the tool record", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		out := runHooksFor(t, home, agent, "2.1.118", "install", "--provider", "claude")
		if got := claudeHookEvents(t, file); got["PostToolUseFailure"] != 0 || !strings.Contains(out, "left out PostToolUseFailure (from 2.1.119), Interrupt (from 2.1.335): found 2.1.118") {
			t.Fatalf("2.1.118 got %v, printed %q", got, out)
		}
		runHooksFor(t, home, agent, "2.1.119", "install", "--provider", "claude")
		if got := claudeHookEvents(t, file); got["PostToolUseFailure"] != 1 {
			t.Fatalf("2.1.119 got %v, want PostToolUseFailure", got)
		}
	})

	t.Run("[TC-PDAGENT-170] status says an install from before the CLI knew Interrupt is partial, and the version is asked of the CLI on the PATH given", func(t *testing.T) {
		home := t.TempDir()
		runHooksFor(t, home, agent, "", "install", "--provider", "claude")
		if out := runHooksFor(t, home, agent, "", "status", "--provider", "claude"); !strings.Contains(out, "claude    installed") {
			t.Fatalf("status with no CLI found: %q", out)
		}
		if out := runHooksFor(t, home, agent, "2.1.346", "status", "--provider", "claude"); !strings.Contains(out, "partial (8 of 11 events)") {
			t.Fatalf("status for 2.1.346: %q", out)
		}

		bin := t.TempDir()
		script := filepath.Join(bin, "claude")
		if err := os.WriteFile(script, []byte("#!/bin/sh\necho '2.1.346 (Claude Code)'\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		if got := cliVersion("claude", Deps{}, func(name string) string { return map[string]string{"PATH": "relative:" + bin}[name] }); got != "2.1.346" {
			t.Fatalf("version from the PATH given: %q", got)
		}
		if got := cliVersion("claude", Deps{}, func(string) string { return "" }); got != "" {
			t.Fatalf("version with no PATH: %q", got)
		}
		if got := cliVersion("opencode", Deps{}, func(string) string { return bin }); got != "" {
			t.Fatalf("a CLI with no gated events was asked: %q", got)
		}
	})
}
