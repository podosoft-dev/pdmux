//go:build windows

package activity

import (
	"errors"
	"time"
)

// private refuses on Windows, where this agent reads no session activity.
func (s *HookStore) private() error { return privateDir(s.Dir) }

func privateDir(string) error { return errors.New("activity records are not kept on Windows") }

// lock refuses on Windows, where no record is written.
func (s *HookStore) lock(string, time.Duration) (func(), error) {
	return nil, errors.New("activity records are not kept on Windows")
}

func lockFile(string, time.Duration) (func(), error) {
	return nil, errors.New("activity records are not kept on Windows")
}

// Stamp orders nothing on Windows, where no record is written.
func Stamp() int64 { return 0 }
