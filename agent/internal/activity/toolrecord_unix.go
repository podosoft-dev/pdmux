//go:build !windows

package activity

import (
	"errors"
	"os"
	"syscall"
	"time"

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

// lockRecordWithin is lockRecord waiting at most wait for the lock. Past it,
// locked is false and the handle is the file opened to append only, without
// the lock: a hook must not hold its CLI on a lock another process keeps.
func lockRecordWithin(file string, wait time.Duration) (handle *os.File, unlock func(), locked bool, err error) {
	deadline := time.Now().Add(wait)
	for {
		handle, err := os.OpenFile(file, os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW, 0o600)
		if err != nil {
			return nil, nil, false, err
		}
		if err := unix.Flock(int(handle.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
			handle.Close()
			if !errors.Is(err, unix.EWOULDBLOCK) {
				return nil, nil, false, err
			}
			if !time.Now().Before(deadline) {
				break
			}
			time.Sleep(5 * time.Millisecond)
			continue
		}
		info, errLocked := handle.Stat()
		current, errCurrent := os.Lstat(file)
		if errLocked == nil && errCurrent == nil && os.SameFile(info, current) && info.Mode().IsRegular() {
			return handle, func() { _ = unix.Flock(int(handle.Fd()), unix.LOCK_UN); _ = handle.Close() }, true, nil
		}
		_ = unix.Flock(int(handle.Fd()), unix.LOCK_UN)
		handle.Close()
		if !time.Now().Before(deadline) {
			break
		}
	}
	appending, err := os.OpenFile(file, os.O_WRONLY|os.O_APPEND|os.O_CREATE|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, nil, false, err
	}
	if info, err := appending.Stat(); err != nil || !info.Mode().IsRegular() {
		appending.Close()
		return nil, nil, false, ErrRecordUnreadable
	}
	return appending, func() { _ = appending.Close() }, false, nil
}

// lockHeld locks a file the caller just made, which nobody else waits on yet.
func lockHeld(handle *os.File) (func(), error) {
	if err := unix.Flock(int(handle.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return nil, err
	}
	return func() { _ = unix.Flock(int(handle.Fd()), unix.LOCK_UN) }, nil
}
