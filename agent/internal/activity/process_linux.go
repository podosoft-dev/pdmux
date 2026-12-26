//go:build linux

package activity

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// Snapshot reads the process table. ok is false when it cannot be read.
func Snapshot() (Table, bool) { return snapshotProc("/proc") }

// snapshotProc reads a /proc-shaped directory; a test passes a fixture.
func snapshotProc(dir string) (Table, bool) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, false
	}
	procs := make([]Proc, 0, len(entries))
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 {
			continue
		}
		stat, err := os.ReadFile(filepath.Join(dir, entry.Name(), "stat"))
		if err != nil {
			// Exited between the listing and the read: ordinary.
			continue
		}
		if proc, ok := parseStat(pid, stat); ok {
			procs = append(procs, proc)
		}
	}
	return newSnapshot(procs, func(pid int) []string { return argvIn(dir, pid) }), true
}

func argvIn(dir string, pid int) []string {
	raw, err := os.ReadFile(filepath.Join(dir, strconv.Itoa(pid), "cmdline"))
	if err != nil || len(raw) == 0 {
		return nil
	}
	return strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00")
}

// ArgvOf reads one process's arguments, nil for one that is gone or cannot be read.
func ArgvOf(pid int) []string { return argvIn("/proc", pid) }

// ParentOf reads one process's parent, without reading the rest of the table.
// ok is false for a process that is gone or cannot be read.
func ParentOf(pid int) (int, bool) {
	stat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return 0, false
	}
	proc, ok := parseStat(pid, stat)
	return proc.PPID, ok
}

// CommOf reads one process's name (Proc.Comm), "" for one that is gone or cannot be read.
func CommOf(pid int) string {
	stat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return ""
	}
	proc, _ := parseStat(pid, stat)
	return proc.Comm
}

// parseStat reads /proc/<pid>/stat. The name is in parentheses and may itself
// hold spaces and parentheses, so the fields are counted from the LAST `)`.
func parseStat(pid int, stat []byte) (Proc, bool) {
	open := bytes.IndexByte(stat, '(')
	closing := bytes.LastIndexByte(stat, ')')
	if open < 0 || closing < open {
		return Proc{}, false
	}
	// state ppid pgrp session tty_nr tpgid …
	fields := strings.Fields(string(stat[closing+1:]))
	if len(fields) < 6 {
		return Proc{}, false
	}
	ppid, _ := strconv.Atoi(fields[1])
	pgid, _ := strconv.Atoi(fields[2])
	tpgid, _ := strconv.Atoi(fields[5])
	if tpgid < 0 {
		tpgid = 0
	}
	start, _ := startField(stat)
	return Proc{
		PID: pid, PPID: ppid, PGID: pgid, TPGID: tpgid, Comm: string(stat[open+1 : closing]),
		Start: start, Zombie: endedState(fields[0]),
	}, true
}

// endedState says a process state letter is that of a process that has ended.
func endedState(letter string) bool { return letter == "Z" || letter == "X" || letter == "x" }

// Started is when pid started (Proc.Start), and "" for a process that is gone or has
// ended and waits for its parent. An error says that it could not be read, which is
// neither: an agent out of descriptors must not take a running process for a gone one.
func Started(pid int) (string, error) {
	stat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	proc, ok := parseStat(pid, stat)
	if !ok || proc.Start == "" {
		return "", fmt.Errorf("the state of process %d cannot be read", pid)
	}
	if proc.Zombie {
		return "", nil
	}
	return proc.Start, nil
}

// processStart is when pid started, in clock ticks after boot (the 22nd field
// of /proc/<pid>/stat): the same for the whole life of the process, and
// different for a later process given the same pid.
func processStart(pid int) (string, bool) {
	stat, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return "", false
	}
	return startField(stat)
}

// startField reads starttime out of a stat line; the command name before it
// can hold spaces and parentheses, so fields are counted after the last ')'.
func startField(stat []byte) (string, bool) {
	closing := bytes.LastIndexByte(stat, ')')
	if closing < 0 {
		return "", false
	}
	fields := strings.Fields(string(stat[closing+1:]))
	if len(fields) < 20 {
		return "", false
	}
	if _, err := strconv.ParseUint(fields[19], 10, 64); err != nil {
		return "", false
	}
	return fields[19], true
}
