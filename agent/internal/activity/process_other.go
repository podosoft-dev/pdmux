//go:build !linux && !darwin

package activity

import "errors"

// Snapshot cannot read processes on this platform; sessions there carry no
// activity rather than a guess.
func Snapshot() (Table, bool) { return nil, false }

// ParentOf cannot read processes on this platform either.
func ParentOf(int) (int, bool) { return 0, false }

// processStart cannot read a process's start time on this platform: a tmux
// server is named by its pid alone (ServerIdentity).
func processStart(int) (string, bool) { return "", false }

// Started cannot read it on this platform either.
func Started(int) (string, error) { return "", errors.ErrUnsupported }
