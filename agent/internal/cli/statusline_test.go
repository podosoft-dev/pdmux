//go:build !windows

package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// statuslinePayload is what Claude Code 2.1.341 sends after a response, trimmed: the
// account had a weekly window only.
func statuslinePayload() string {
	return `{"session_id":"s","workspace":{"current_dir":"/srv/app"},"rate_limits":{"seven_day":{"used_percentage":28,"resets_at":` +
		strconv.FormatInt(time.Now().Unix()+86_400, 10) + `}}}`
}

func runStatusline(t *testing.T, dir, payload string, env map[string]string) (string, string, int) {
	t.Helper()
	var out, errOut bytes.Buffer
	merged := map[string]string{"CLAUDE_CONFIG_DIR": dir}
	for key, value := range env {
		merged[key] = value
	}
	code := Main(t.Context(), []string{"usage", "statusline"}, Deps{
		Stdin: strings.NewReader(payload), Stdout: &out, Stderr: &errOut, Home: t.TempDir(), Env: merged,
	})
	return out.String(), errOut.String(), code
}

func keepOriginal(t *testing.T, dir string, original any) {
	t.Helper()
	data, _ := json.Marshal(original)
	if err := os.WriteFile(filepath.Join(dir, statuslineStoreName), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func snapshotWritten(t *testing.T, dir string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "pdmux-usage.json"))
	if err != nil {
		return nil
	}
	var document map[string]any
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatalf("snapshot is not JSON: %s", data)
	}
	return document
}

func TestUsageStatusline(t *testing.T) {
	t.Run("[TC-PDAUTO-027] the original runs on the same input, and its output and exit code come back alone", func(t *testing.T) {
		dir := t.TempDir()
		seen := filepath.Join(dir, "seen")
		keepOriginal(t, dir, map[string]any{"type": "command", "command": "cat > '" + seen + "'; printf 'me@box:/srv/app'; printf 'warn' >&2; exit 3", "padding": 0})
		payload := statuslinePayload()
		out, errOut, code := runStatusline(t, dir, payload, nil)
		if out != "me@box:/srv/app" || errOut != "warn" || code != 3 {
			t.Fatalf("got %q / %q / %d, want the original's own output and exit 3", out, errOut, code)
		}
		if got, _ := os.ReadFile(seen); string(got) != payload {
			t.Fatalf("the original read %q, want the payload byte for byte", got)
		}
		snapshot := snapshotWritten(t, dir)
		weekly, _ := snapshot["seven_day"].(map[string]any)
		if weekly["used_pct"] != float64(28) || weekly["remaining_pct"] != float64(72) {
			t.Fatalf("snapshot = %v", snapshot)
		}
		if info, _ := os.Stat(filepath.Join(dir, "pdmux-usage.json")); info.Mode().Perm() != 0o600 {
			t.Fatalf("snapshot mode %v, want 0600", info.Mode().Perm())
		}
	})

	t.Run("[TC-PDAUTO-027] a payload it cannot read still shows the original, and records nothing", func(t *testing.T) {
		dir := t.TempDir()
		keepOriginal(t, dir, map[string]any{"type": "command", "command": "printf 'kept'"})
		for _, payload := range []string{"not json {", "", `{"rate_limits":"later"}`} {
			out, errOut, code := runStatusline(t, dir, payload, nil)
			if out != "kept" || errOut != "" || code != 0 {
				t.Fatalf("%q: %q / %q / %d", payload, out, errOut, code)
			}
		}
		if snapshotWritten(t, dir) != nil {
			t.Fatal("wrote a snapshot without numbers")
		}
	})

	t.Run("[TC-PDAUTO-027] a directory it cannot write still shows the original", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root writes a read-only directory")
		}
		dir := t.TempDir()
		keepOriginal(t, dir, map[string]any{"type": "command", "command": "printf 'kept'"})
		if err := os.Chmod(dir, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
		if out, errOut, code := runStatusline(t, dir, statuslinePayload(), nil); out != "kept" || errOut != "" || code != 0 {
			t.Fatalf("%q / %q / %d", out, errOut, code)
		}
		if snapshotWritten(t, dir) != nil {
			t.Fatal("a snapshot appeared in a read-only directory")
		}
	})

	t.Run("[TC-PDAUTO-027] no status line of one's own prints nothing, and the wrapper never runs itself", func(t *testing.T) {
		for name, original := range map[string]any{
			"none recorded":   nil,
			"null":            "null",
			"not JSON":        "{ broken",
			"not a command":   map[string]any{"type": "static", "command": "printf no"},
			"empty command":   map[string]any{"type": "command", "command": "  "},
			"the wrapper too": map[string]any{"type": "command", "command": "'/opt/pdmux/bin/pdmux-agent' usage statusline"},
		} {
			dir := t.TempDir()
			switch value := original.(type) {
			case nil:
			case string:
				_ = os.WriteFile(filepath.Join(dir, statuslineStoreName), []byte(value), 0o600)
			default:
				keepOriginal(t, dir, value)
			}
			out, errOut, code := runStatusline(t, dir, statuslinePayload(), nil)
			if out != "" || errOut != "" || code != 0 {
				t.Fatalf("%s: %q / %q / %d", name, out, errOut, code)
			}
			if snapshotWritten(t, dir) == nil {
				t.Fatalf("%s: the numbers were not recorded", name)
			}
		}
		dir := t.TempDir()
		keepOriginal(t, dir, map[string]any{"type": "command", "command": "printf again"})
		if out, _, _ := runStatusline(t, dir, statuslinePayload(), map[string]string{statuslineEnvMarker: "1"}); out != "" {
			t.Fatalf("a wrapper run by its own original ran it again: %q", out)
		}
	})
}

func readJSONFile(t *testing.T, path string) any {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var value any
	if err := json.Unmarshal(data, &value); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	return value
}

// indentJSON is a value with two-space indent and a final newline, as a new settings file is written.
func indentJSON(compact []byte) ([]byte, error) {
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, compact, "", "  "); err != nil {
		return nil, err
	}
	pretty.WriteByte('\n')
	return pretty.Bytes(), nil
}

func TestHooksStatusline(t *testing.T) {
	const agent = "/opt/pdmux/bin/pdmux-agent"
	const ownLine = `{"type":"command","command":"printf 'me@%s' \"$(cat | wc -c | tr -d ' ')\"","padding":2,"refreshInterval":5}`
	// A person's settings in the form this package writes, so "put back exactly" is byte for byte.
	settingsWith := func(line string) string {
		compact := `{"theme":"dark","model":"opus"}`
		if line != "" {
			compact = `{"theme":"dark","statusLine":` + line + `,"model":"opus"}`
		}
		pretty, err := indentJSON([]byte(compact))
		if err != nil {
			panic(err)
		}
		return string(pretty)
	}
	setup := func(t *testing.T, settings string) (string, string) {
		t.Helper()
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		_ = os.MkdirAll(filepath.Dir(file), 0o755)
		if err := os.WriteFile(file, []byte(settings), 0o644); err != nil {
			t.Fatal(err)
		}
		return home, file
	}
	statusLineOf := func(t *testing.T, file string) map[string]any {
		t.Helper()
		line, _ := readJSONFile(t, file).(map[string]any)["statusLine"].(map[string]any)
		return line
	}

	t.Run("[TC-PDAUTO-028] install wraps the status line and keeps the person's own; uninstall puts it back exactly", func(t *testing.T) {
		home, file := setup(t, settingsWith(ownLine))
		before, _ := os.ReadFile(file)
		out, code := runHooks(t, home, agent, "install", "--provider", "claude")
		if code != 0 || !strings.Contains(out, "statusline wrapped") {
			t.Fatalf("install: %d %s", code, out)
		}
		data, _ := os.ReadFile(file)
		text := string(data)
		if strings.Index(text, `"theme"`) > strings.Index(text, `"statusLine"`) || strings.Index(text, `"statusLine"`) > strings.Index(text, `"model"`) {
			t.Fatalf("keys reordered:\n%s", text)
		}
		line := statusLineOf(t, file)
		if line["command"] != "'"+agent+"' usage statusline" || line["type"] != "command" || line["padding"] != float64(2) || line["refreshInterval"] != float64(5) {
			t.Fatalf("statusLine = %v — padding and refresh must stay the person's", line)
		}
		var want any
		_ = json.Unmarshal([]byte(ownLine), &want)
		store := filepath.Join(home, ".claude", statuslineStoreName)
		if got := readJSONFile(t, store); string(mustJSON(got)) != string(mustJSON(want)) {
			t.Fatalf("kept %v, want the person's status line", got)
		}
		if info, _ := os.Stat(store); info.Mode().Perm() != 0o600 {
			t.Fatalf("store mode %v", info.Mode().Perm())
		}
		if out, _ := runHooks(t, home, agent, "status", "--provider", "claude"); !strings.Contains(out, "statusline wrapped (your status line runs inside it)") {
			t.Fatalf("status: %s", out)
		}

		if out, code := runHooks(t, home, agent, "uninstall", "--provider", "claude"); code != 0 || !strings.Contains(out, "statusline restored") {
			t.Fatalf("uninstall: %d %s", code, out)
		}
		if after, _ := os.ReadFile(file); string(after) != string(before) {
			t.Fatalf("uninstall left\n%s\nwant\n%s", after, before)
		}
		if _, err := os.Stat(store); !os.IsNotExist(err) {
			t.Fatal("the kept copy outlived the uninstall")
		}
	})

	t.Run("[TC-PDAUTO-028] a second install never wraps the wrapper; a moved binary only moves the command", func(t *testing.T) {
		home, file := setup(t, settingsWith(ownLine))
		runHooks(t, home, agent, "install", "--provider", "claude")
		store := filepath.Join(home, ".claude", statuslineStoreName)
		kept, _ := os.ReadFile(store)
		if out, _ := runHooks(t, home, agent, "install", "--provider", "claude"); !strings.Contains(out, "statusline unchanged") {
			t.Fatalf("second install: %s", out)
		}
		moved := "/home/user/.local/bin/pdmux-agent"
		runHooks(t, home, moved, "install", "--provider", "claude")
		if line := statusLineOf(t, file); line["command"] != "'"+moved+"' usage statusline" {
			t.Fatalf("statusLine = %v", line)
		}
		if again, _ := os.ReadFile(store); string(again) != string(kept) {
			t.Fatalf("a reinstall replaced the kept status line with\n%s", again)
		}
		if out, _ := runHooks(t, home, agent, "status", "--provider", "claude"); !strings.Contains(out, "statusline wrapped for another binary") {
			t.Fatalf("status from the old path: %s", out)
		}
	})

	t.Run("[TC-PDAUTO-028] no status line of one's own: one is added, and uninstall takes it away again", func(t *testing.T) {
		home, file := setup(t, settingsWith(""))
		before, _ := os.ReadFile(file)
		runHooks(t, home, agent, "install", "--provider", "claude")
		if line := statusLineOf(t, file); len(line) != 2 || line["type"] != "command" || line["command"] != "'"+agent+"' usage statusline" {
			t.Fatalf("statusLine = %v", line)
		}
		if out, _ := runHooks(t, home, agent, "status", "--provider", "claude"); !strings.Contains(out, "you had no status line of your own") {
			t.Fatalf("status: %s", out)
		}
		runHooks(t, home, agent, "uninstall", "--provider", "claude")
		if after, _ := os.ReadFile(file); string(after) != string(before) {
			t.Fatalf("uninstall left\n%s", after)
		}
	})

	t.Run("[TC-PDAUTO-028] the installed wrapper prints exactly what the person's status line prints", func(t *testing.T) {
		home, _ := setup(t, settingsWith(ownLine))
		runHooks(t, home, agent, "install", "--provider", "claude")
		payload := statuslinePayload()
		var line struct{ Command string }
		_ = json.Unmarshal([]byte(ownLine), &line)
		direct := exec.Command("/bin/sh", "-c", line.Command)
		direct.Stdin = strings.NewReader(payload)
		want, err := direct.Output()
		if err != nil {
			t.Fatal(err)
		}
		var out, errOut bytes.Buffer
		code := Main(t.Context(), []string{"usage", "statusline"}, Deps{Stdin: strings.NewReader(payload), Stdout: &out, Stderr: &errOut, Home: home, Env: map[string]string{}})
		if out.String() != string(want) || errOut.Len() != 0 || code != 0 {
			t.Fatalf("wrapped %q / %q / %d, the status line alone %q", out.String(), errOut.String(), code, want)
		}
		if snapshotWritten(t, filepath.Join(home, ".claude")) == nil {
			t.Fatal("no snapshot beside the settings")
		}
	})

	t.Run("[TC-PDAUTO-028] CLAUDE_CONFIG_DIR, --project, --dry-run and a status line that is not a command", func(t *testing.T) {
		configDir := t.TempDir()
		var out, errOut bytes.Buffer
		Main(t.Context(), []string{"hooks", "install", "--provider", "claude"}, Deps{Stdout: &out, Stderr: &errOut, Home: t.TempDir(), Executable: agent, Env: map[string]string{"CLAUDE_CONFIG_DIR": configDir}})
		if _, err := os.Stat(filepath.Join(configDir, statuslineStoreName)); err != nil {
			t.Fatalf("CLAUDE_CONFIG_DIR: %v\n%s%s", err, out.String(), errOut.String())
		}

		home, project := t.TempDir(), t.TempDir()
		runHooks(t, home, agent, "install", "--provider", "claude", "--project", project)
		if data, _ := os.ReadFile(filepath.Join(project, ".claude", "settings.local.json")); strings.Contains(string(data), "statusLine") {
			t.Fatalf("--project wrapped a status line:\n%s", data)
		}

		home, file := setup(t, settingsWith(ownLine))
		before, _ := os.ReadFile(file)
		dry, code := runHooks(t, home, agent, "install", "--provider", "claude", "--dry-run")
		if code != 0 || !strings.Contains(dry, "statusline would be wrapped") || !strings.Contains(dry, "would be kept in") {
			t.Fatalf("dry run: %d %s", code, dry)
		}
		if after, _ := os.ReadFile(file); string(after) != string(before) {
			t.Fatal("dry run wrote settings")
		}
		if _, err := os.Stat(filepath.Join(home, ".claude", statuslineStoreName)); !os.IsNotExist(err) {
			t.Fatal("dry run kept a copy")
		}

		home, file = setup(t, settingsWith(`{"type":"static","text":"hi"}`))
		if out, _ := runHooks(t, home, agent, "install", "--provider", "claude"); !strings.Contains(out, "statusline left as it is (not a command)") {
			t.Fatalf("install: %s", out)
		}
		if line := statusLineOf(t, file); line["type"] != "static" {
			t.Fatalf("statusLine = %v", line)
		}
	})

	t.Run("[TC-PDAUTO-028] a wrapper the person replaced is theirs: uninstall leaves it and drops the stale copy", func(t *testing.T) {
		home, file := setup(t, settingsWith(ownLine))
		runHooks(t, home, agent, "install", "--provider", "claude")
		settings := readJSONFile(t, file).(map[string]any)
		settings["statusLine"] = map[string]any{"type": "command", "command": "printf new"}
		_ = os.WriteFile(file, mustJSON(settings), 0o644)
		if out, _ := runHooks(t, home, agent, "uninstall", "--provider", "claude"); !strings.Contains(out, "statusline not wrapped") {
			t.Fatalf("uninstall: %s", out)
		}
		if line := statusLineOf(t, file); line["command"] != "printf new" {
			t.Fatalf("statusLine = %v", line)
		}
		if _, err := os.Stat(filepath.Join(home, ".claude", statuslineStoreName)); !os.IsNotExist(err) {
			t.Fatal("a stale copy was left")
		}
	})
}
