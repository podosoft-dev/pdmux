//go:build !windows

package cli

import (
	"fmt"
	"io/fs"
	"os"
	"syscall"
)

// keepOwner gives the new file the owner of the one it replaces: run as root, a rename
// would otherwise leave a person's settings belonging to root. Another account's file
// that cannot be given back to it is not replaced. The group is kept where it may be.
func keepOwner(file *os.File, replaces fs.FileInfo) error {
	was, ok := replaces.Sys().(*syscall.Stat_t)
	if !ok {
		return nil
	}
	if int(was.Uid) != os.Geteuid() {
		if err := file.Chown(int(was.Uid), -1); err != nil {
			return fmt.Errorf("it belongs to another account (uid %d), so not changing it", was.Uid)
		}
	}
	if int(was.Gid) != os.Getegid() {
		_ = file.Chown(-1, int(was.Gid))
	}
	return nil
}
