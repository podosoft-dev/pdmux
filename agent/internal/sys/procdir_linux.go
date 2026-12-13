package sys

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// ProcessDir is a running process's current directory, or "" when the platform
// will not say. Linux reads the `/proc/<pid>/cwd` link: one readlink, no cache.
func ProcessDir(_ context.Context, pid int) string {
	if pid <= 0 {
		return ""
	}
	target, err := os.Readlink(filepath.Join("/proc", strconv.Itoa(pid), "cwd"))
	if err != nil || !filepath.IsAbs(target) {
		return ""
	}
	// A directory removed while the process sits in it reads "<path> (deleted)".
	if strings.HasSuffix(target, " (deleted)") {
		return ""
	}
	return target
}

// TerminalForeground is the process group the controlling terminal of pid
// delivers input to (`tpgid` in `/proc/<pid>/stat`), or 0 when unknown. It
// stands in for a session helper too old to report the foreground itself.
func TerminalForeground(pid int) int {
	if pid <= 0 {
		return 0
	}
	stat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return 0
	}
	// The command name is in parentheses and may hold spaces and parentheses
	// itself, so the fields are counted from the LAST closing one.
	end := strings.LastIndexByte(string(stat), ')')
	if end < 0 {
		return 0
	}
	fields := strings.Fields(string(stat[end+1:]))
	// state ppid pgrp session tty_nr tpgid
	if len(fields) < 6 {
		return 0
	}
	tpgid, err := strconv.Atoi(fields[5])
	if err != nil || tpgid <= 0 {
		return 0
	}
	return tpgid
}
