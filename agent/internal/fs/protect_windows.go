package fs

import (
	"os"
	"strings"

	"golang.org/x/sys/windows"
)

// handlePlace is where an open file really is, read from the system by handle.
func handlePlace(handle *os.File) string {
	raw, err := handle.SyscallConn()
	if err != nil {
		return ""
	}
	place := ""
	_ = raw.Control(func(fd uintptr) {
		buf := make([]uint16, 1024)
		n, err := windows.GetFinalPathNameByHandle(windows.Handle(fd), &buf[0], uint32(len(buf)), 0)
		if err != nil || n == 0 || int(n) > len(buf) {
			return
		}
		place = strings.TrimPrefix(windows.UTF16ToString(buf[:n]), `\\?\`)
	})
	return place
}
