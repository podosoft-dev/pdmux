//go:build darwin

package activity

import (
	"path/filepath"

	"golang.org/x/sys/unix"
)

// terminalLineMode says whether pid's controlling terminal is in line mode.
func terminalLineMode(pid int) (lineMode, ok bool) {
	proc, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || proc.Eproc.Tdev <= 0 {
		return false, false
	}
	paths, _ := filepath.Glob("/dev/ttys*")
	for _, path := range paths {
		var stat unix.Stat_t
		if unix.Stat(path, &stat) == nil && stat.Rdev == proc.Eproc.Tdev {
			return lineModeOf(path, unix.TIOCGETA)
		}
	}
	return false, false
}
