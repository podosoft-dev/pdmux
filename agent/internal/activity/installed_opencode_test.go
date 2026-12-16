//go:build unix

package activity

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// openCodeFake is `opencode` 1.19.6 as far as its settings go (read in its program and measured,
// 2026-12-16): it makes its main folder whatever it is asked, and for the models it adds "$schema" to each settings file without one, makes the main file where
// there is none, writes a .gitignore, and has npm fetch a package unless node_modules is there
// and the lock names it. It takes providers from the files and from a plugin in the folder.
const openCodeFake = `#!/bin/sh
main=${XDG_CONFIG_HOME:-$HOME/.config}/opencode
mkdir -p "$main"
[ "$1" = models ] || { echo 1.19.6; exit 0; }
home=${OPENCODE_TEST_HOME:-$HOME}/.opencode
managed=${OPENCODE_TEST_MANAGED_CONFIG_DIR:-$HOME/etc-opencode}
[ -e "$main/config.json" ] || [ -e "$main/opencode.json" ] || [ -e "$main/opencode.jsonc" ] || echo '{ "$schema": "x" }' >"$main/opencode.jsonc"
for folder in "$main" "$home" "$managed" ${OPENCODE_CONFIG_DIR:-}; do
  [ -d "$folder" ] || continue
  for name in config.json opencode.json opencode.jsonc; do
    file=$folder/$name
    [ -e "$file" ] || continue
    grep -q schema "$file" || { text=$(sed '1s/{/{ "$schema": "x",/' "$file"); printf '%s\n' "$text" >"$file"; }
    sed -n 's/.*"provider": "\([^"]*\)".*/\1/p' "$file"
    key=$(sed -n 's/.*{file:\([^}]*\)}.*/\1/p' "$file")
    [ -z "$key" ] || cat "$folder/$key" >/dev/null || exit 1
  done
  cat "$folder"/plugins/*.js 2>/dev/null | sed -n 's/.*adds \([^ ]*\).*/\1/p'
  [ "$folder" != "$managed" ] || continue
  [ -e "$folder/.gitignore" ] || echo node_modules >"$folder/.gitignore"
  if [ ! -d "$folder/node_modules" ] || ! grep -q @opencode-ai/plugin "$folder/package-lock.json" 2>/dev/null; then
    mkdir -p "$folder/node_modules"; echo fetched >>"$folder/package.json"; echo npm >>"$HOME/npm-ran"
  fi
done
`

// tree is every name below a folder with its kind, text and time.
func tree(t *testing.T, root string) string {
	t.Helper()
	var out strings.Builder
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		text, _ := os.ReadFile(path)
		target, _ := os.Readlink(path)
		fmt.Fprintf(&out, "%s %s %s %s %q\n", path, info.Mode(), info.ModTime().Format(time.RFC3339Nano), target, text)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out.String()
}

func TestOpenCodeModels(t *testing.T) {
	// look is one look at a home that holds files, and what the fake answers when run as it is.
	look := func(t *testing.T, files map[string]string, more ...string) (asked protocol.AiProgram, home string) {
		t.Helper()
		home = t.TempDir()
		bin := t.TempDir()
		if err := os.WriteFile(filepath.Join(bin, "opencode"), []byte(openCodeFake), 0o755); err != nil {
			t.Fatal(err)
		}
		for name, text := range files {
			path := filepath.Join(home, name)
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			if target, link := strings.CutPrefix(text, "-> "); link {
				if err := os.Symlink(target, path); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		before := tree(t, home)
		stateDir := filepath.Join(t.TempDir(), "state")
		found := FindInstalled(context.Background(), Builtin(), InstallOptions{
			Env:       append([]string{"HOME=" + home, "PATH=/usr/bin:/bin"}, more...),
			StateDir:  stateDir,
			LoginPath: func(context.Context, string, []string) (string, bool) { return bin + ":/usr/bin:/bin", true },
		})
		if after := tree(t, home); after != before {
			t.Errorf("a look changed the person's files:\n%s\nwas\n%s", after, before)
		}
		if left, _ := filepath.Glob(filepath.Join(stateDir, "*")); len(left) != 0 {
			t.Errorf("a look left %v", left)
		}
		for _, program := range found.Programs {
			if program.ID == "opencode" {
				return program, home
			}
		}
		t.Fatalf("found %v", found.Programs)
		return asked, home
	}

	t.Run("[TC-PDAGENT-489][TC-PDAGENT-490] a look lists what the settings name and changes none of them", func(t *testing.T) {
		for _, c := range []struct {
			name  string
			files map[string]string
			want  string
		}{
			{"no schema", map[string]string{".config/opencode/opencode.json": `{ "provider": "mine/one" }`}, "mine/one"},
			{"comments", map[string]string{".config/opencode/opencode.jsonc": "{\n  // my models\n  \"provider\": \"mine/two\"\n}\n"}, "mine/two"},
			{"no home for it", map[string]string{".bashrc": ""}, ""},
			{"a folder without a file", map[string]string{".config/opencode/plugins/mine.js": "// adds plug/three \n"}, "plug/three"},
			{"all of it", map[string]string{
				".config/opencode/config.json":       `{ "provider": "old/four", "key": "{file:../keys/one}" }`,
				".config/opencode/opencode.jsonc":    `{ "provider": "mine/five", "key": "{file:./key}" }`,
				".config/opencode/key":               "secret",
				".config/opencode/package.json":      "{}",
				".config/opencode/node_modules/x/y":  "a module",
				".config/keys/one":                   "secret",
				".opencode/opencode.json":            `{ "provider": "home/six" }`,
				".opencode/bin/opencode":             "a program",
				"dotfiles/opencode.json":             `{ "provider": "linked/seven" }`,
				".config/opencode/opencode.json":     "-> ../../dotfiles/opencode.json",
				".local/share/opencode/auth.json":    "{}",
				".config/opencode/plugins/mine.js":   "// adds plug/eight \n",
				".config/opencode/plugins/broken.js": "-> /nowhere",
			}, "old/four,linked/seven,mine/five,plug/eight,home/six"},
		} {
			program, home := look(t, c.files)
			if program.Models == nil || strings.Join(*program.Models, ",") != c.want {
				t.Fatalf("%s: lists %v, want %s", c.name, program.Models, c.want)
			}
			if _, err := os.Stat(filepath.Join(home, "npm-ran")); err == nil {
				t.Fatalf("%s: had npm fetch a package", c.name)
			}
		}
	})

	t.Run("[TC-PDAGENT-489] an administrator's settings are read and not changed", func(t *testing.T) {
		managed := t.TempDir()
		if err := os.WriteFile(filepath.Join(managed, "opencode.json"), []byte(`{ "provider": "org/one" }`), 0o644); err != nil {
			t.Fatal(err)
		}
		before := tree(t, managed)
		program, _ := look(t, map[string]string{".bashrc": ""}, "OPENCODE_TEST_MANAGED_CONFIG_DIR="+managed)
		if program.Models == nil || strings.Join(*program.Models, ",") != "org/one" || tree(t, managed) != before {
			t.Fatalf("lists %v, and the folder is\n%s", program.Models, tree(t, managed))
		}
	})

	t.Run("[TC-PDAGENT-490] where it cannot be asked without a change the models are not known, and it is still installed", func(t *testing.T) {
		for _, c := range []struct {
			name  string
			files map[string]string
			env   string
		}{
			{"a file the environment names", map[string]string{"own.json": `{ "provider": "mine/one" }`}, "OPENCODE_CONFIG=/x/own.json"},
			{"a folder the environment names", map[string]string{"own/opencode.json": "{}"}, "OPENCODE_CONFIG_DIR=/x/own"},
			{"a settings file that is a folder", map[string]string{".config/opencode/opencode.json/x": ""}, "A=b"},
		} {
			program, _ := look(t, c.files, c.env)
			if program.Models != nil || versionOf(program) != "1.19.6" {
				t.Fatalf("%s: %v at %s", c.name, program.Models, versionOf(program))
			}
		}
	})

	t.Run("[TC-PDAGENT-490] without a folder for its copies nothing is run, and it is still installed", func(t *testing.T) {
		file := filepath.Join(t.TempDir(), "file")
		if err := os.WriteFile(file, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		program := askProgram(t.Context(), func(context.Context, string, []string, sys.Options) sys.Result {
			t.Error("ran it")
			return sys.Result{}
		}, "/x/opencode", Profile{ID: "opencode", ListModels: []string{"models"}}, []string{"HOME=" + t.TempDir()}, filepath.Join(file, "state"), time.Now())
		if program.ID != "opencode" || program.Models != nil || program.Version != nil {
			t.Fatalf("says %+v", program)
		}
	})

	t.Run("[TC-PDAGENT-489] a copy an ended agent left goes after an hour, one in use stays", func(t *testing.T) {
		stateDir, now := t.TempDir(), time.Now()
		old, used := filepath.Join(stateDir, openCodeFolder+"1"), filepath.Join(stateDir, openCodeFolder+"2")
		for _, folder := range []string{old, used} {
			if err := os.Mkdir(folder, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Chtimes(old, now, now.Add(-2*time.Hour)); err != nil {
			t.Fatal(err)
		}
		_, done, ok := openCodeEnv([]string{"HOME=" + t.TempDir()}, stateDir, now)
		if !ok {
			t.Fatal("no look")
		}
		left, _ := filepath.Glob(filepath.Join(stateDir, "*"))
		info, err := os.Stat(left[len(left)-1])
		if err != nil || len(left) != 2 || info.Mode().Perm() != 0o700 {
			t.Fatalf("there are %v, %v", left, info)
		}
		if _, err := os.Stat(old); err == nil {
			t.Fatal("the old one is still there")
		}
		done()
		if left, _ := filepath.Glob(filepath.Join(stateDir, "*")); len(left) != 1 || left[0] != used {
			t.Fatalf("there are %v", left)
		}
	})
}
