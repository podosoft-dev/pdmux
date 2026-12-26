//go:build unix

package cli

import (
	"errors"
	"io/fs"
	"os"
	"syscall"
)

// userID is this process's user; a test replaces it.
var userID = os.Getuid

// ownSocket says path is a socket of this user's, or nothing yet: a request can carry the text
// of a note, which goes to no other account.
func ownSocket(path string) bool {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return true
	}
	if err != nil || info.Mode()&fs.ModeSocket == 0 {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == userID()
}
