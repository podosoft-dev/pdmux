//go:build !windows

package activity

import (
	"errors"
	"os"
	"syscall"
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
