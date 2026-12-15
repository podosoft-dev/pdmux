//go:build !windows

package activity

import (
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// ownedBy is whether the file belongs to the user uid.
func ownedBy(info os.FileInfo, uid int) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && uid >= 0 && stat.Uid == uint32(uid)
}

// singleFile opens path without following a link at its last part, and without
// waiting for a writer (a FIFO), and is the open file and its information when
// it is a regular file of the user uid with exactly one link. The caller closes
// the file.
func singleFile(path string, uid int) (*os.File, os.FileInfo, bool) {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, false
	}
	file := os.NewFile(uintptr(fd), path)
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || !ownedBy(info, uid) {
		file.Close()
		return nil, nil, false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || uint64(stat.Nlink) != 1 {
		file.Close()
		return nil, nil, false
	}
	return file, info, true
}
