//go:build !windows

package sys

import (
	"os"
	"strconv"
	"syscall"
)

// scanLimit bounds the fallback scan when no descriptor directory can be read.
const scanLimit = 4096

// SealInheritedDescriptors marks every open descriptor above stderr close-on-exec,
// so no child of this process inherits it.
//
// WHY: the agent inherits whatever its launcher left open. The desktop app starts it
// from Electron, whose main process holds about seventy descriptors without
// close-on-exec (its own sockets and pipes, its resource files, and the pipes of
// whoever launched Electron). Go passes every such descriptor to each child it
// starts, so the session engine and every shell in a terminal held them, and the
// launcher never saw its pipes close while a session lived (measured 2026-12-13,
// Linux: 68 in the engine, 61 in a login shell). Call it first in main, before
// anything can start a child.
//
// ⚠ IT NEVER CLOSES ANYTHING. The Go runtime may already own descriptors by the time
// main runs, and closing one that belongs to someone else is how a process dies at a
// random later moment. Close-on-exec only changes what an exec passes on.
// Descriptors 0 to 2 are left alone: an embedded agent's stdin is its lifetime pipe,
// and the engine is started with its own standard streams.
func SealInheritedDescriptors() {
	for _, fd := range openDescriptors() {
		if fd > 2 {
			syscall.CloseOnExec(fd)
		}
	}
}

// openDescriptors lists this process's open descriptors: from /proc/self/fd on
// Linux, /dev/fd on macOS and the BSDs, else every number up to a bounded limit
// (setting close-on-exec on a number that is not open fails harmlessly).
func openDescriptors() []int {
	for _, dir := range []string{"/proc/self/fd", "/dev/fd"} {
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) == 0 {
			continue
		}
		fds := make([]int, 0, len(entries))
		for _, entry := range entries {
			if fd, err := strconv.Atoi(entry.Name()); err == nil {
				fds = append(fds, fd)
			}
		}
		return fds
	}
	limit := scanLimit
	var rlimit syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &rlimit); err == nil && rlimit.Cur < uint64(limit) {
		limit = int(rlimit.Cur)
	}
	fds := make([]int, 0, limit)
	for fd := 0; fd < limit; fd++ {
		fds = append(fds, fd)
	}
	return fds
}
