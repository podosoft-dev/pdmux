//go:build !unix

package cli

import (
	"errors"
	"os/user"
	"time"
)

// autoHooks: the agent adds no hooks by itself here; the hook command is for a POSIX shell.
const autoHooks = false

func lockLedger(string, time.Duration) (func(), error) {
	return nil, errors.New("not supported on this platform")
}

func inodeOf(string) uint64        { return 0 }
func mayWrite(string) bool         { return false }
func onlyOursToChange(string) bool { return false }

func homeOf(account *user.User) string {
	if account == nil {
		return ""
	}
	return account.HomeDir
}

func runAs(Deps, string, string, []string) int { return exitFailed }
