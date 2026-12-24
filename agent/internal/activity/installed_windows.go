//go:build windows

package activity

import (
	"context"
	"errors"
	"os"

	"golang.org/x/sys/windows"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// tryLockFile takes file's exclusive lock without waiting; false with no error when
// somebody holds it. Closing the file, or the process ending, gives it up.
func tryLockFile(file *os.File) (bool, error) {
	err := windows.LockFileEx(windows.Handle(file.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, new(windows.Overlapped))
	if errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
		return false, nil
	}
	return err == nil, err
}

// inheritedLock is none on Windows: a command given an extra file does not start there, and
// a lock stays with the process that took it.
func inheritedLock(*os.File) []*os.File { return nil }

// LoginShell is empty on Windows: a service there runs with the user's own
// PATH, and there is no login shell to ask.
func LoginShell(env []string) string { return "" }

// LoginShellPath is the agent's own PATH.
func LoginShellPath(_ context.Context, _ string, env []string) (string, bool) {
	path := sys.EnvValue(env, "PATH")
	return path, path != ""
}
