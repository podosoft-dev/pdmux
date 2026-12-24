package activity

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// offPathHost is an account with CLIs that pdmux installed (set/) and linked into its
// ~/.local/bin, and one folder (own/) that a person's shell may have on its PATH.
type offPathHost struct {
	home, links, set, own string
	// installed are the CLIs that pdmux installed; path and answered are the shell's.
	installed []string
	path      []string
	answered  bool
}

func newOffPathHost(t *testing.T, installed ...string) *offPathHost {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake CLIs are shell scripts, and pdmux installs none on Windows")
	}
	home := t.TempDir()
	host := &offPathHost{home: home, links: filepath.Join(home, ".local", "bin"), set: t.TempDir(), own: t.TempDir(), installed: installed, answered: true}
	host.path = []string{host.own}
	if err := os.MkdirAll(host.links, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range installed {
		script(t, host.set, name, `[ "$1" = models ] && echo local/one || echo 2.1.200`)
		if err := os.Symlink(filepath.Join(host.set, name), filepath.Join(host.links, name)); err != nil {
			t.Fatal(err)
		}
	}
	return host
}

// look says of every CLI that the look reports whether it carries offPath.
func (host *offPathHost) look(t *testing.T) map[string]bool {
	t.Helper()
	path := ""
	for _, dir := range host.path {
		path += dir + string(os.PathListSeparator)
	}
	found := FindInstalled(context.Background(), Builtin(), InstallOptions{
		Env: []string{"PATH=/usr/bin:/bin", "HOME=" + host.home}, StateDir: t.TempDir(),
		LoginPath: func(context.Context, string, []string) (string, bool) { return path, host.answered },
		Lookup:    func(string) string { return "" },
		Pinned: func(name string) string {
			for _, one := range host.installed {
				if one == name {
					return filepath.Join(host.set, name)
				}
			}
			return ""
		},
	})
	said := map[string]bool{}
	for _, program := range found.Programs {
		if program.Version == nil {
			t.Errorf("%s is reported without its version", program.ID)
		}
		said[program.ID] = program.OffPath != nil && *program.OffPath
	}
	return said
}

func TestInstalledOffPath(t *testing.T) {
	t.Run("[TC-PDAGENT-601] a CLI that pdmux installed and the shell's PATH misses is marked, and no other", func(t *testing.T) {
		host := newOffPathHost(t, "claude", "opencode")
		script(t, host.own, "codex", `echo "codex-cli 0.175.0"`)
		said := host.look(t)
		if len(said) != 3 || !said["claude"] || !said["opencode"] || said["codex"] {
			t.Errorf("marked = %v", said)
		}
	})

	t.Run("[TC-PDAGENT-602] a CLI that the shell finds is not marked", func(t *testing.T) {
		for name, arrange := range map[string]func(*testing.T, *offPathHost){
			"the link folder is on the PATH": func(_ *testing.T, host *offPathHost) { host.path = append(host.path, host.links) },
			"the PATH names it with ~":       func(_ *testing.T, host *offPathHost) { host.path = append(host.path, "~/.local/bin") },
			"a person's own of the name": func(t *testing.T, host *offPathHost) {
				script(t, host.own, "claude", `echo 1.0.0`)
			},
			"the shell did not answer": func(_ *testing.T, host *offPathHost) { host.answered = false },
		} {
			t.Run(name, func(t *testing.T) {
				host := newOffPathHost(t, "claude")
				arrange(t, host)
				if said := host.look(t); len(said) != 1 || said["claude"] {
					t.Errorf("marked = %v", said)
				}
			})
		}
	})

	t.Run("[TC-PDAGENT-602] a CLI that pdmux did not install is never marked", func(t *testing.T) {
		host := newOffPathHost(t)
		script(t, host.links, "claude", `echo 1.0.0`)
		script(t, host.own, "codex", `echo 1.0.0`)
		if said := host.look(t); len(said) != 1 || said["codex"] {
			t.Errorf("marked = %v", said)
		}
	})

	t.Run("[TC-PDAGENT-603] nothing is marked where ~/.local/bin on the PATH would not help", func(t *testing.T) {
		for name, leave := range map[string]func(at string) error{
			"no link":            func(string) error { return nil },
			"a link to nothing":  func(at string) error { return os.Symlink(at+".gone", at) },
			"a file not to run":  func(at string) error { return os.WriteFile(at, []byte("notes"), 0o644) },
			"a folder of a name": func(at string) error { return os.Mkdir(at, 0o755) },
		} {
			t.Run(name, func(t *testing.T) {
				host := newOffPathHost(t, "claude")
				at := filepath.Join(host.links, "claude")
				if err := os.Remove(at); err != nil {
					t.Fatal(err)
				}
				if err := leave(at); err != nil {
					t.Fatal(err)
				}
				if said := host.look(t); len(said) != 1 || said["claude"] {
					t.Errorf("marked = %v", said)
				}
			})
		}
	})
}
