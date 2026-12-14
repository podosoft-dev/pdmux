//go:build !windows

package cli

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// The settings limits that are Unix file kinds and modes: a FIFO, a mode that
// shuts the account out, a symlink. Windows has none of them in this form.
func TestHookSettingsFileKinds(t *testing.T) {
	versions := settingsVersions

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
