//go:build !windows

package activity

import (
	"errors"
	"os"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// private is whether the directory is this user's alone.
func (s *HookStore) private() error { return privateDir(s.Dir) }

// privateDir is whether dir is a directory this user owns and nobody else can
// read, write or enter.
func privateDir(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !info.IsDir() || !ok || int(stat.Uid) != os.Getuid() || info.Mode().Perm()&0o077 != 0 {
		return errors.New("activity directory is not private")
	}
	return nil
}

// lock takes the lock of a terminal's hooks, waiting at most wait. The file is
// opened without following a link, and the lock counts only while the file
// locked is still the one at the path (Prune or a gone server's clean-up may
// remove it). Its time is touched, so Prune never takes one in use.
func (s *HookStore) lock(key string, wait time.Duration) (func(), error) {
	file, err := s.lockPath(key)
	if err != nil {
		return nil, err
	}
	return lockFile(file, wait)
}

// lockFile is lock for one file of the store.
func lockFile(file string, wait time.Duration) (func(), error) {
	deadline := time.Now().Add(wait)
	for {
		handle, err := os.OpenFile(file, os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW, 0o600)
		if err != nil {
			return nil, err
		}
		if err := unix.Flock(int(handle.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
			handle.Close()
			if !errors.Is(err, unix.EWOULDBLOCK) || !time.Now().Before(deadline) {
				return nil, errors.New("activity record is locked")
			}
			time.Sleep(5 * time.Millisecond)
			continue
		}
		locked, errLocked := handle.Stat()
		current, errCurrent := os.Lstat(file)
		if errLocked == nil && errCurrent == nil && os.SameFile(locked, current) && locked.Mode().IsRegular() {
			now := time.Now()
			_ = os.Chtimes(file, now, now)
			return func() { _ = unix.Flock(int(handle.Fd()), unix.LOCK_UN); _ = handle.Close() }, nil
		}
		_ = unix.Flock(int(handle.Fd()), unix.LOCK_UN)
		handle.Close()
		if !time.Now().Before(deadline) {
			return nil, errors.New("activity record lock moved")
		}
	}
}

// Stamp is now on the host's monotonic clock, in nanoseconds. Every process on
// the host reads the same clock, and it never steps back as the wall clock
// can, so two hooks' stamps say which event reached its hook first.
func Stamp() int64 {
	var now unix.Timespec
	if unix.ClockGettime(unix.CLOCK_MONOTONIC, &now) != nil {
		return 0
	}
	return now.Nano()
}
