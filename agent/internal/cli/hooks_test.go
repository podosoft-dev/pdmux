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
