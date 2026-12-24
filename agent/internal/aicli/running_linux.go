package aicli

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// running is every process with the paths it was started by: the file it runs, as the kernel
// has it, and its arguments, where a script's own path is. ok is false when that cannot be
// told, which must not be read as "none".
//
// ⚠ BOTH ARE NEEDED. Codex forbids others to look into it, and then the link to its file cannot
// be read, though its arguments can; and the program of a script is Node.js.
func running() ([]process, bool) { return runningIn("/proc") }

func runningIn(proc string) ([]process, bool) {
	entries, err := os.ReadDir(proc)
	if err != nil {
		return nil, false
	}
	var out []process
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		dir := filepath.Join(proc, entry.Name())
		one := process{pid: pid}
		exe, exeErr := os.Readlink(filepath.Join(dir, "exe"))
		if exeErr == nil {
			one.paths = append(one.paths, exe)
		}
		raw, err := os.ReadFile(filepath.Join(dir, "cmdline"))
		if err == nil {
			one.paths = append(one.paths, strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00")...)
		} else if exeErr != nil && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ESRCH) && isOwn(dir) {
			return nil, false
		}
		out = append(out, one)
	}
	return out, true
}

// isOwn says whether a process is this account's, the only one that is sure to have started
// what is in its home. Another's may be hidden from it altogether.
func isOwn(dir string) bool {
	info, err := os.Stat(dir)
	if err != nil {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Getuid()
}
