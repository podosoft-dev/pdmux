//go:build linux

package activity

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// InFront is whether pid has its terminal: it is not stopped, and not behind another job of
// the shell. A process in no terminal, and one that cannot be read, is not said to be behind.
func InFront(pid int) bool {
	stat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return true
	}
	proc, ok := parseStat(pid, stat)
	if !ok {
		return true
	}
	state := strings.Fields(string(stat[bytes.LastIndexByte(stat, ')')+1:]))[0]
	return inFront(proc.PGID, proc.TPGID, state == "T")
}

// ProgramOf is the file pid runs, "" when it cannot be read.
func ProgramOf(pid int) string {
	path, err := os.Readlink(filepath.Join("/proc", strconv.Itoa(pid), "exe"))
	if err != nil {
		return ""
	}
	// The kernel's mark on a file that was replaced: what is there now is the program too.
	return strings.TrimSuffix(path, " (deleted)")
}

// EnvOf is one variable of the environment pid was started with, "" for none. known is false
// when the system does not show the environment.
func EnvOf(pid int, name string) (value string, known bool) {
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "environ"))
	if err != nil || len(raw) == 0 {
		return "", false
	}
	return envOf(strings.Split(string(raw), "\x00"), name), true
}
