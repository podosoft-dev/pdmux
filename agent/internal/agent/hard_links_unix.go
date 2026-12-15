//go:build unix

package agent

import (
	"os"
	"syscall"
)

// hardLinks is how many names the file has; false when the system does not say.
func hardLinks(info os.FileInfo) (uint64, bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return uint64(stat.Nlink), true //nolint:unconvert // uint16 on darwin
}
