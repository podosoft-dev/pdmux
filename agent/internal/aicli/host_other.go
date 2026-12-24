//go:build !linux && !darwin

package aicli

import "errors"

// installs is false: the launcher is a shell script, and none of the files is for this system.
const installs = false

func isMusl() bool  { return false }
func hasAVX2() bool { return true }

func freeBytes(string) (int64, error) { return 0, errors.ErrUnsupported }

func running() ([]process, bool) { return nil, false }
