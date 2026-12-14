//go:build !windows

package fs

import (
	"os"
	"syscall"
)

// tempOpenFlags: O_NONBLOCK keeps an open from waiting. O_NOFOLLOW is belt and braces only: os.Root.OpenFile
// adds it itself and then follows symlinks that stay inside the root, so it is NOT what refuses a link.
// What does is the Lstat-then-fstat SameFile check in Temp.open, which must stay.
const tempOpenFlags = syscall.O_NOFOLLOW | syscall.O_NONBLOCK

// DefaultTemp is the temporary folder as this process sees it (`os.TempDir`, which
// honours TMPDIR) and `/tmp`, each fixed once. nil when neither exists.
func DefaultTemp() *Temp {
	return NewTemp([]string{os.TempDir(), "/tmp"}, uint32(os.Geteuid()), fileOwner)
}

func fileOwner(info os.FileInfo) (uint32, bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return stat.Uid, true
}
