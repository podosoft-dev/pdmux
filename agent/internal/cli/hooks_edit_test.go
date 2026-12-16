package cli

import (
	"bytes"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// treeOf is everything under the folders, byte by byte: each path with its kind, mode,
// modification time and content or link target. Two equal trees mean nothing was written,
// not even the same bytes again.
func treeOf(t *testing.T, dirs ...string) string {
	t.Helper()
	var lines []string
	for _, dir := range dirs {
		err := filepath.WalkDir(dir, func(path string, _ fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			info, err := os.Lstat(path)
			if err != nil {
				return err
			}
			content := ""
			switch {
			case info.Mode()&os.ModeSymlink != 0:
				content, _ = os.Readlink(path)
			case info.Mode().IsRegular():
				data, err := os.ReadFile(path)
				if err != nil {
					content = "unreadable"
				} else {
					content = string(data)
				}
			}
			lines = append(lines, fmt.Sprintf("%s %v %d %q", path, info.Mode(), info.ModTime().UnixNano(), content))
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	sort.Strings(lines)
	return strings.Join(lines, "\n")
}

func writeFileAt(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func readText(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// runHooksSeam is runHooks with what another program does just before the file is put in place.
func runHooksSeam(t *testing.T, home, executable string, beforeSwap func(string), argv ...string) (string, int) {
	t.Helper()
	var out, errOut bytes.Buffer
	code := Main(t.Context(), append([]string{"hooks"}, argv...), Deps{
		Stdout: &out, Stderr: &errOut, Home: home, Executable: executable, Env: map[string]string{},
		CLIVersion: func(string) string { return "" }, BeforeSettingsSwap: beforeSwap,
	})
	return out.String() + errOut.String(), code
}

func TestHooksHandRunEdits(t *testing.T) {
	const agent = "/opt/pdmux/bin/pdmux-agent"
	const own = "{\n  \"theme\": \"dark\",\n  \"statusLine\": { \"type\": \"command\", \"command\": \"me && you\" },\n  \"env\": { \"A\": \"1\" }\n}\n"

	t.Run("[TC-PDAGENT-431] install and uninstall keep one copy of the file as it was before the command, for its owner alone", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		writeFileAt(t, file, own, 0o644)
		names := func() string {
			entries, _ := os.ReadDir(filepath.Dir(file))
			var out []string
			for _, entry := range entries {
				out = append(out, entry.Name())
			}
			return strings.Join(out, " ")
		}
		// The command changes the file twice (the hooks, then the status line): the copy
		// is from before the first.
		if out, code := runHooks(t, home, agent, "install", "--provider", "claude"); code != 0 {
			t.Fatalf("install: %d %s", code, out)
		}
		if got := readText(t, file+settingsBackupSuffix); got != own {
			t.Fatalf("the copy is\n%s", got)
		}
		if info, _ := os.Stat(file + settingsBackupSuffix); info.Mode().Perm() != 0o600 {
			t.Fatalf("the copy's mode is %v", info.Mode().Perm())
		}
		if got := names(); got != "pdmux-statusline.json settings.json settings.json.pdmux-backup" {
			t.Fatalf("left in the folder: %s", got)
		}
		installed := readText(t, file)
		if out, code := runHooks(t, home, agent, "uninstall", "--provider", "claude"); code != 0 {
			t.Fatalf("uninstall: %d %s", code, out)
		}
		if got := readText(t, file+settingsBackupSuffix); got != installed {
			t.Fatalf("uninstall's copy is\n%s", got)
		}
		if got := names(); got != "settings.json settings.json.pdmux-backup" {
			t.Fatalf("left in the folder: %s", got)
		}
		// A command that changes nothing keeps the copy it has.
		before := treeOf(t, home)
		runHooks(t, home, agent, "uninstall", "--provider", "claude")
		if after := treeOf(t, home); after != before {
			t.Fatalf("nothing to change, and something changed:\n%s\n---\n%s", before, after)
		}
	})

	t.Run("[TC-PDAGENT-431] until the new file is whole the old one stays; a copy that cannot be kept stops the change", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		writeFileAt(t, file, own, 0o640)
		// A CLI that opened the file before keeps reading the whole old one.
		opened, err := os.Open(file)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = opened.Close() }()
		var ready []string
		out, code := runHooksSeam(t, home, agent, func(path string) {
			if path != file || len(ready) > 0 {
				return
			}
			// This is the moment a kill would hit: what is in place is whole, and so is
			// the file about to replace it.
			if got := readText(t, file); got != own {
				t.Errorf("already changed in place:\n%s", got)
			}
			siblings, _ := filepath.Glob(filepath.Join(filepath.Dir(file), ".settings.json.*"))
			for _, sibling := range siblings {
				ready = append(ready, readText(t, sibling))
			}
		}, "install", "--provider", "claude", "--no-statusline")
		if code != 0 || len(ready) != 1 || ready[0] != readText(t, file) {
			t.Fatalf("%d %s\nready: %q", code, out, ready)
		}
		if got, err := io.ReadAll(opened); err != nil || string(got) != own {
			t.Fatalf("the file was written in place: %v\n%s", err, got)
		}
		if info, _ := os.Stat(file); info.Mode().Perm() != 0o640 {
			t.Fatalf("the mode became %v", info.Mode().Perm())
		}

		home = t.TempDir()
		file = filepath.Join(home, ".claude", "settings.json")
		writeFileAt(t, file, own, 0o644)
		if err := os.Mkdir(file+settingsBackupSuffix, 0o755); err != nil {
			t.Fatal(err)
		}
		if out, code := runHooks(t, home, agent, "install", "--provider", "claude", "--no-statusline"); code == 0 || !strings.Contains(out, "could not keep a copy") {
			t.Fatalf("%d %s", code, out)
		}
		if got := readText(t, file); got != own {
			t.Fatalf("changed with no copy kept:\n%s", got)
		}
	})

	t.Run("[TC-PDAGENT-432] a read-only file is left as it is, and the command fails saying why", func(t *testing.T) {
		for _, provider := range []string{"claude", "codex"} {
			home := t.TempDir()
			file := hookFileFor(provider, "", home, func(string) string { return "" }).path
			writeFileAt(t, file, own, 0o444)
			before := treeOf(t, home)
			for _, argv := range [][]string{{"install", "--provider", provider}, {"install", "--provider", provider, "--dry-run"}} {
				if out, code := runHooks(t, home, agent, argv...); code != exitFailed || !strings.Contains(out, "read-only (mode 0444)") {
					t.Fatalf("%v: %d %s", argv, code, out)
				}
			}
			if after := treeOf(t, home); after != before {
				t.Fatalf("changed:\n%s\n---\n%s", before, after)
			}
			// Installed and made read-only since: uninstall refuses too.
			_ = os.Chmod(file, 0o644)
			runHooks(t, home, agent, "install", "--provider", provider)
			_ = os.Chmod(file, 0o400)
			// (What it does keep is the account's wish, in the agent's own hooks.json.)
			before = treeOf(t, filepath.Dir(file))
			if out, code := runHooks(t, home, agent, "uninstall", "--provider", provider); code != exitFailed || !strings.Contains(out, "read-only (mode 0400)") {
				t.Fatalf("uninstall: %d %s", code, out)
			}
			if after := treeOf(t, filepath.Dir(file)); after != before {
				t.Fatalf("uninstall changed:\n%s\n---\n%s", before, after)
			}
		}
	})

	t.Run("[TC-PDAGENT-432] a link that leaves the settings folder is neither followed nor replaced", func(t *testing.T) {
		home, dotfiles := t.TempDir(), t.TempDir()
		target := filepath.Join(dotfiles, "settings.json")
		writeFileAt(t, target, own, 0o644)
		missing := filepath.Join(dotfiles, "not-there.json")
		for _, link := range []struct{ path, to string }{
			{filepath.Join(home, ".claude", "settings.json"), target},
			{filepath.Join(home, ".codex", "hooks.json"), missing},
			{filepath.Join(home, ".config", "opencode", "plugins"), dotfiles},
		} {
			if err := os.MkdirAll(filepath.Dir(link.path), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(link.to, link.path); err != nil {
				t.Fatal(err)
			}
		}
		before := treeOf(t, home, dotfiles)
		for _, provider := range []string{"claude", "codex", "opencode"} {
			if out, code := runHooks(t, home, agent, "install", "--provider", provider); code != exitFailed || !strings.Contains(out, "which is outside") {
				t.Fatalf("%s: %d %s", provider, code, out)
			}
		}
		if after := treeOf(t, home, dotfiles); after != before {
			t.Fatalf("changed:\n%s\n---\n%s", before, after)
		}
		// The folder itself may be a link: the file is then inside it.
		whole := t.TempDir()
		if err := os.Symlink(dotfiles, filepath.Join(whole, ".claude")); err != nil {
			t.Fatal(err)
		}
		if out, code := runHooks(t, whole, agent, "install", "--provider", "claude"); code != 0 {
			t.Fatalf("a linked folder: %d %s", code, out)
		}
	})

	t.Run("[TC-PDAGENT-433] every other byte stays: keys, order, values, characters and indentation, and uninstall gives the file back", func(t *testing.T) {
		const hook = `{"type": "command", "command": "a && b < c > d"}`
		for name, text := range map[string]string{
			"two spaces":     own,
			"no hooks":       "{\n  \"model\": \"opus\"\n}\n",
			"no end newline": "{\n  \"model\": \"opus\"\n}",
			"tabs":           "{\n\t\"model\": \"opus\",\n\t\"hooks\": {\n\t\t\"Stop\": [\n\t\t\t{\n\t\t\t\t\"hooks\": [\n\t\t\t\t\t" + hook + "\n\t\t\t\t]\n\t\t\t}\n\t\t]\n\t},\n\t\"z\": 1.50e3\n}\n",
			"four spaces":    "{\n    \"permissions\": {\"allow\": [\"Bash(ls:*)\", \"Read\"],   \"deny\": [ ]},\n\n    \"hooks\": {\n        \"Stop\": [{\"matcher\": \"\", \"hooks\": [" + hook + "]}]\n    }\n}\n",
			"windows lines":  "{\r\n  \"model\": \"opus\",\r\n  \"statusLine\": {\r\n    \"type\": \"command\",\r\n    \"command\": \"x && y\"\r\n  }\r\n}\r\n",
			"one line":       `{"model":"opus","hooks":{"Stop":[{"hooks":[{"type":"command","command":"a&&b"}]}]},"z":[1,2]}`,
			"spaced line":    `{ "model": "\u00e9 é 👍", "statusLine": { "type": "command", "command": "x > /dev/null && y" } }` + "\n",
		} {
			t.Run(name, func(t *testing.T) {
				home := t.TempDir()
				file := filepath.Join(home, ".claude", "settings.json")
				writeFileAt(t, file, text, 0o644)
				if out, code := runHooks(t, home, agent, "install", "--provider", "claude"); code != 0 {
					t.Fatalf("install: %d %s", code, out)
				}
				installed := readText(t, file)
				if got := len(claudeHookEvents(t, file)); got != len(hookEvents["claude"]) {
					t.Fatalf("%d events:\n%s", got, installed)
				}
				// Each line of theirs is still there, in order and to the letter (their
				// status line apart: it is wrapped).
				rest := installed
				for _, line := range strings.SplitAfter(text, "\n") {
					if !strings.Contains(strings.TrimSpace(text), "\n") {
						break // one line: the round trip below is the whole check
					}
					line = strings.TrimSuffix(strings.TrimRight(line, "}]\r\n"), ",")
					if strings.TrimSpace(line) == "" || strings.Contains(text, "statusLine") && strings.Contains(line, `"command":`) {
						continue
					}
					at := strings.Index(rest, line)
					if at < 0 {
						t.Fatalf("%q is gone or moved:\n%s", line, installed)
					}
					rest = rest[at+len(line):]
				}
				// What is added is indented as the file is.
				unit := map[string]string{"tabs": "\t", "four spaces": "    "}[name]
				for _, line := range strings.Split(installed, "\n") {
					for unit != "" && strings.HasPrefix(line, unit) {
						line = strings.TrimPrefix(line, unit)
					}
					if unit != "" && strings.TrimLeft(line, " \t") != line {
						t.Fatalf("%q is not indented by %q:\n%s", line, unit, installed)
					}
				}
				if strings.Contains(installed, "\\u0026") || strings.Contains(installed, "\\u003") {
					t.Fatalf("characters rewritten:\n%s", installed)
				}
				if strings.Contains(text, "\r\n") && strings.Count(installed, "\n") != strings.Count(installed, "\r\n") {
					t.Fatalf("line endings mixed:\n%q", installed)
				}
				if !strings.Contains(strings.TrimSpace(text), "\n") && strings.Contains(strings.TrimSpace(installed), "\n") {
					t.Fatalf("one line became several:\n%s", installed)
				}
				// A moved binary changes its path in our entries and nothing else.
				const moved = "/home/user/.local/bin/pdmux-agent"
				runHooks(t, home, moved, "install", "--provider", "claude")
				if got, want := readText(t, file), strings.ReplaceAll(installed, agent, moved); got != want {
					t.Fatalf("moved:\n%s\nwant\n%s", got, want)
				}
				if out, code := runHooks(t, home, moved, "uninstall", "--provider", "claude"); code != 0 {
					t.Fatalf("uninstall: %d %s", code, out)
				}
				if got := readText(t, file); got != text {
					t.Fatalf("uninstall left\n%q\nwant\n%q", got, text)
				}
			})
		}
	})

	t.Run("[TC-PDAGENT-433] the agent's path goes in as it is written, not as escapes", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		writeFileAt(t, file, own, 0o644)
		runHooks(t, home, "/opt/R&D <x>/pdmux-agent", "install", "--provider", "claude")
		if got := readText(t, file); !strings.Contains(got, "/opt/R&D <x>/pdmux-agent") || strings.Contains(got, "\\u00") {
			t.Fatalf("installed:\n%s", got)
		}
	})

	t.Run("[TC-PDAGENT-433] a key written twice is not guessed at", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		writeFileAt(t, file, `{"hooks": {}, "hooks": {"Stop": []}}`, 0o644)
		before := treeOf(t, home)
		if out, code := runHooks(t, home, agent, "install", "--provider", "claude", "--no-statusline"); code == 0 || !strings.Contains(out, "twice") {
			t.Fatalf("%d %s", code, out)
		}
		if after := treeOf(t, home); after != before {
			t.Fatalf("changed:\n%s", after)
		}
	})

	t.Run("[TC-PDAGENT-433] a status line an earlier version kept goes back under the file's own indentation", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		writeFileAt(t, file, "{\n    \"statusLine\": {\"type\": \"command\", \"command\": \"'"+agent+"' usage statusline\"}\n}\n", 0o644)
		writeFileAt(t, filepath.Join(home, ".claude", statuslineStoreName), "{\n  \"type\": \"command\",\n  \"command\": \"mine\"\n}\n", 0o600)
		runHooks(t, home, agent, "uninstall", "--provider", "claude")
		const want = "{\n    \"statusLine\": {\n      \"type\": \"command\",\n      \"command\": \"mine\"\n    }\n}\n"
		if got := readText(t, file); got != want {
			t.Fatalf("restored\n%s", got)
		}
	})

	t.Run("[TC-PDAGENT-434] a change another program made after the read is kept: the edit starts over from it", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		writeFileAt(t, file, own, 0o644)
		const theirs = "{\n  \"theme\": \"light\",\n  \"added\": true\n}\n"
		times := 0
		out, code := runHooksSeam(t, home, agent, func(string) {
			if times++; times == 1 {
				writeFileAt(t, file, theirs, 0o644)
			}
		}, "install", "--provider", "claude", "--no-statusline")
		got := readText(t, file)
		if code != 0 || times != 2 || !strings.Contains(got, `"added": true`) || !strings.Contains(got, `"light"`) || len(claudeHookEvents(t, file)) != len(hookEvents["claude"]) {
			t.Fatalf("%d after %d tries, %s\n%s", code, times, out, got)
		}
		if backup := readText(t, file+settingsBackupSuffix); backup != theirs {
			t.Fatalf("the copy is of the version that was replaced earlier:\n%s", backup)
		}

		// A file this removal would delete is not deleted once it holds something else.
		home = t.TempDir()
		file = filepath.Join(home, ".codex", "hooks.json")
		runHooks(t, home, agent, "install", "--provider", "codex")
		times = 0
		runHooksSeam(t, home, agent, func(string) {
			if times++; times == 1 {
				writeFileAt(t, file, strings.Replace(readText(t, file), "{", "{\n  \"mine\": 1,", 1), 0o644)
			}
		}, "uninstall", "--provider", "codex")
		if got := readText(t, file); got != "{\n  \"mine\": 1\n}\n" {
			t.Fatalf("uninstall left %q", got)
		}
	})

	t.Run("[TC-PDAGENT-434] a file that never holds still is left to the other program", func(t *testing.T) {
		home := t.TempDir()
		file := filepath.Join(home, ".claude", "settings.json")
		writeFileAt(t, file, own, 0o644)
		times := 0
		last := ""
		out, code := runHooksSeam(t, home, agent, func(string) {
			times++
			last = fmt.Sprintf("{\"n\": %d}\n", times)
			writeFileAt(t, file, last, 0o644)
		}, "install", "--provider", "claude", "--no-statusline")
		if code != exitFailed || !strings.Contains(out, "keeps changing") || readText(t, file) != last {
			t.Fatalf("%d after %d tries, %s\n%s", code, times, out, readText(t, file))
		}
	})
}
