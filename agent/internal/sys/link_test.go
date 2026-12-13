//go:build !windows

package sys

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveLink(t *testing.T) {
	t.Run("[TC-PDAGENT-159] a write target is the file a chain of links ends at, or the path a dangling link names", func(t *testing.T) {
		dir := t.TempDir()
		file := filepath.Join(dir, "real.json")
		if err := os.WriteFile(file, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got, err := ResolveLink(file); err != nil || got != file {
			t.Fatalf("a plain file: %q %v", got, err)
		}
		if got, err := ResolveLink(filepath.Join(dir, "absent")); err != nil || got != filepath.Join(dir, "absent") {
			t.Fatalf("an absent file: %q %v", got, err)
		}
		_ = os.Mkdir(filepath.Join(dir, "sub"), 0o700)
		mustLink(t, "../real.json", filepath.Join(dir, "sub", "relative"))
		mustLink(t, filepath.Join(dir, "sub", "relative"), filepath.Join(dir, "chain"))
		if got, err := ResolveLink(filepath.Join(dir, "chain")); err != nil || got != file {
			t.Fatalf("a chain: %q %v", got, err)
		}
		mustLink(t, "gone/settings.json", filepath.Join(dir, "dangling"))
		if got, err := ResolveLink(filepath.Join(dir, "dangling")); err != nil || got != filepath.Join(dir, "gone", "settings.json") {
			t.Fatalf("dangling: %q %v", got, err)
		}
		mustLink(t, "loop-b", filepath.Join(dir, "loop-a"))
		mustLink(t, "loop-a", filepath.Join(dir, "loop-b"))
		if _, err := ResolveLink(filepath.Join(dir, "loop-a")); err == nil {
			t.Fatal("a loop resolved")
		}
	})
}

func mustLink(t *testing.T, target, name string) {
	t.Helper()
	if err := os.Symlink(target, name); err != nil {
		t.Fatal(err)
	}
}
