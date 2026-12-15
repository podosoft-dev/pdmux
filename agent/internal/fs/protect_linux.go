package fs

import (
	"os"
	"strconv"
)

// handlePlace is where an open file really is, read from the kernel by descriptor
// (not from the name it was opened by). Empty when it cannot be told.
func handlePlace(handle *os.File) string {
	raw, err := handle.SyscallConn()
	if err != nil {
		return ""
	}
	place := ""
	_ = raw.Control(func(fd uintptr) {
		if target, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(int(fd))); err == nil {
			place = target
		}
	})
	return place
}
