//go:build !windows

package git

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/fs"
)

func TestUntrackedRecheck(t *testing.T) {
	t.Run("[TC-PDAGENT-346] (untracked) an untracked hard link to the config is refused, and a name swapped after the check fails the re-check", func(t *testing.T) {
		base, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		repo := filepath.Join(base, "repo")
		config := filepath.Join(base, "config", "agent.json")
		put(t, config, "TOKEN-ONE\n")
		put(t, filepath.Join(repo, "fresh.txt"), "fresh\n")
		put(t, filepath.Join(repo, "other.txt"), "other\n")
		if err := os.Link(config, filepath.Join(repo, "hard.txt")); err != nil {
			t.Skipf("hard links are not available here: %v", err)
		}
		fs.Protect(fs.Protection{ConfigPath: config, ConfigDirs: []string{filepath.Dir(config)}})
		t.Cleanup(func() { fs.Protect(fs.Protection{}) })

		if refused, _ := untrackedRefused(repo, "hard.txt"); !refused {
			t.Error("a hard link to the config was not refused")
		}
		refused, still := untrackedRefused(repo, "fresh.txt")
		if refused || still == nil {
			t.Fatalf("an ordinary file: refused=%v still=%v", refused, still != nil)
		}
		if !still() {
			t.Error("an unchanged file failed the re-check")
		}
		// Swapped for another file: not the file that was asked about.
		if err := os.Rename(filepath.Join(repo, "other.txt"), filepath.Join(repo, "fresh.txt")); err != nil {
			t.Fatal(err)
		}
		if still() {
			t.Error("a swapped name passed the re-check (identity)")
		}
		// The same file, which has meanwhile become the agent's config (a link made to it, the
		// protection set to that link): same identity, but now refused.
		_, again := untrackedRefused(repo, "fresh.txt")
		meanwhile := filepath.Join(base, "config2", "agent.json")
		if err := os.MkdirAll(filepath.Dir(meanwhile), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(filepath.Join(repo, "fresh.txt"), meanwhile); err != nil {
			t.Fatal(err)
		}
		fs.Protect(fs.Protection{ConfigPath: meanwhile, ConfigDirs: []string{filepath.Dir(meanwhile)}})
		if again() {
			t.Error("a file that became the config passed the re-check")
		}
	})
}
