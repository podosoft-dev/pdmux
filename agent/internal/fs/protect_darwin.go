package fs

import (
	"os"
	"syscall"
	"unsafe"
)

const fGetPath = 50 // F_GETPATH

// handlePlace is where an open file really is, read from the kernel by descriptor.
func handlePlace(handle *os.File) string {
	raw, err := handle.SyscallConn()
	if err != nil {
		return ""
	}
	place := ""
	_ = raw.Control(func(fd uintptr) {
		buf := make([]byte, 1024)
		if _, _, errno := syscall.Syscall(syscall.SYS_FCNTL, fd, fGetPath, uintptr(unsafe.Pointer(&buf[0]))); errno != 0 {
			return
		}
		for i, b := range buf {
			if b == 0 {
				place = string(buf[:i])
				return
			}
		}
	})
	return place
}
