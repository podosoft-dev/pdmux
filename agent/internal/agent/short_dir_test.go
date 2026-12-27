package agent

import (
	"os"
	"path/filepath"
	"testing"
)

// shortPhysicalDir is a folder of the test's own with a short path and no link
// on it: t.TempDir holds the test's name, and on macOS it lies below a link.
func shortPhysicalDir(t *testing.T) string {
	t.Helper()
	made, err := os.MkdirTemp("", "pds")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(made) })
	dir, err := filepath.EvalSymlinks(made)
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

// systemFoldersApart replaces the system's own folders with one below base. On
// macOS the real list holds the folder that test folders are made in.
func systemFoldersApart(t *testing.T, base string) {
	t.Helper()
	saved := systemFolders
	systemFolders = []string{filepath.Join(base, "sys")}
	t.Cleanup(func() { systemFolders = saved })
}
