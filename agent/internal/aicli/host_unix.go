//go:build linux || darwin

package aicli

import (
	"path/filepath"
	"runtime"
	"slices"

	"golang.org/x/sys/cpu"
	"golang.org/x/sys/unix"
)

// installs says whether this agent installs CLIs here at all.
const installs = true

func isMusl() bool { return runtime.GOOS == "linux" && muslAt("/lib", "/lib64") }

// muslAt says whether the C library in these folders is musl. ⚠ ITS LOADER ALONE DOES NOT: a
// Debian with the package `musl` has it beside its own, and an Alpine can have glibc's name
// beside its own (gcompat). Alpine's libc has a name nobody else has.
func muslAt(dirs ...string) bool {
	has := func(name string) bool {
		return slices.ContainsFunc(dirs, func(dir string) bool {
			found, _ := filepath.Glob(filepath.Join(dir, name))
			return len(found) > 0
		})
	}
	return has("libc.musl-*.so.1") || has("ld-musl-*.so.1") && !has("ld-linux*.so.*")
}

func hasAVX2() bool { return cpu.X86.HasAVX2 }

// freeBytes is what this account can still write to the disk dir is on.
func freeBytes(dir string) (int64, error) {
	var stat unix.Statfs_t
	if err := unix.Statfs(dir, &stat); err != nil {
		return 0, err
	}
	return int64(stat.Bavail) * int64(stat.Bsize), nil
}
