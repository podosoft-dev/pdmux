//go:build windows

package activity

import "errors"

// private refuses on Windows, where this agent reads no session activity.
func (s *HookStore) private() error { return privateDir(s.Dir) }

func privateDir(string) error { return errors.New("activity records are not kept on Windows") }
