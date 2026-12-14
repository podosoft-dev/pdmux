//go:build !windows

package activity

import (
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// lockRecord opens a record (creating it, owner-only) and takes its lock. A
// compaction replaces the file while a writer waits on the old one's lock, so
// the lock counts only when the file locked is still the one at the path.
// O_NOFOLLOW: a link planted at the path is refused rather than written through.
func lockRecord(file string) (*os.File, func(), error) {
	for attempt := 0; ; attempt++ {
		handle, err := os.OpenFile(file, os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW, 0o600)
		if err != nil {
			return nil, nil, err
		}
		if err := unix.Flock(int(handle.Fd()), unix.LOCK_EX); err != nil {
			handle.Close()
			return nil, nil, err
		}
		locked, errLocked := handle.Stat()
		current, errCurrent := os.Lstat(file)
		if errLocked == nil && errCurrent == nil && os.SameFile(locked, current) && locked.Mode().IsRegular() {
			return handle, func() { _ = unix.Flock(int(handle.Fd()), unix.LOCK_UN); _ = handle.Close() }, nil
		}
		_ = unix.Flock(int(handle.Fd()), unix.LOCK_UN)
		handle.Close()
		if attempt == 8 {
			return nil, nil, ErrRecordUnreadable
		}
	}
}
