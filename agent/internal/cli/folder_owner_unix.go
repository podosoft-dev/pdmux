//go:build unix

package cli

import (
	"os"
	"path/filepath"
	"syscall"
)

// folderOwner is the uid that owns the folder path is in: who can put another file there.
func folderOwner(path string) (int, bool) {
	info, err := os.Stat(filepath.Dir(path))
	if err != nil {
		return 0, false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return int(stat.Uid), true
}
