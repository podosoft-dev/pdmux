//go:build !windows

package update

import (
	"errors"
	"os"
	"syscall"
)

// processAlive answers "is that pid still there".
//
// Signal 0 is the portable "check, do not deliver". The error cases matter more
// than the success one: ESRCH (and Go's ErrProcessDone) mean gone, EPERM means
// it exists and belongs to somebody else — alive. Anything we cannot classify is
// treated as ALIVE, because refusing an update is recoverable and stealing a
// live lock is not.
func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	err = process.Signal(syscall.Signal(0))
	switch {
	case err == nil:
		return true
	case errors.Is(err, os.ErrProcessDone), errors.Is(err, syscall.ESRCH):
		return false
	default:
		return true
	}
}
