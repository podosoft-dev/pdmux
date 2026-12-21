//go:build linux

package activity

import (
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// terminalLineMode says whether the terminal pid reads from is in line mode.
func terminalLineMode(pid int) (lineMode, ok bool) {
	path, err := os.Readlink("/proc/" + strconv.Itoa(pid) + "/fd/0")
	if err != nil || !strings.HasPrefix(path, "/dev/pts/") && !strings.HasPrefix(path, "/dev/tty") {
		return false, false
	}
	return lineModeOf(path, unix.TCGETS)
}
