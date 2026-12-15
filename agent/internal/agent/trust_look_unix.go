//go:build unix

package agent

import (
	"errors"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// openFolder opens dir to read its entries, and nothing else: a FIFO or a link
// put at that name since it was listed is refused, never waited on or followed.
func openFolder(dir string) (*os.File, error) {
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), dir), nil
}

// folderShared says why a user other than uid could change the open folder
// dir, or "" when only uid can: the folder is not uid's, every user may write
// in it, or a group other than gid (the user's own primary group) may. Read
// from the open folder, so it judges the very folder that is read.
//
// A person's own folders are often writable by their own private group (a
// umask of 002, where each user has a group of their own): that group is gid,
// and such a folder is answered for.
func folderShared(dir *os.File, uid, gid int) (string, error) {
	info, err := statFolder(dir)
	if err != nil {
		return "", err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", errors.New("no owner")
	}
	mode := info.Mode().Perm()
	switch {
	case int64(stat.Uid) != int64(uid):
		return "belongs to another user", nil
	case mode&0o002 != 0:
		return "can be written by every user", nil
	case mode&0o020 != 0 && int64(stat.Gid) != int64(gid):
		return "can be written by a group other than the user's own", nil
	}
	return "", nil
}

// statFolder reads an open folder's owner and mode. A spec makes it fail.
var statFolder = func(dir *os.File) (os.FileInfo, error) { return dir.Stat() }
