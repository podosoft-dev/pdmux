//go:build windows

package activity

import (
	"errors"
	"os"
	"time"
)

// lockRecord refuses on Windows, where this agent keeps no tool records.
func lockRecord(string) (*os.File, func(), error) {
	return nil, nil, errors.New("tool records are not kept on Windows")
}

// lockRecordWithin refuses on Windows too.
func lockRecordWithin(string, time.Duration) (*os.File, func(), bool, error) {
	return nil, nil, false, errors.New("tool records are not kept on Windows")
}

// lockHeld refuses on Windows too.
func lockHeld(*os.File) (func(), error) {
	return nil, errors.New("tool records are not kept on Windows")
}
