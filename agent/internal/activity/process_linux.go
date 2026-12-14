//go:build linux

package activity

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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
	return newSnapshot(procs, func(pid int) []string {
		raw, err := os.ReadFile(filepath.Join(dir, strconv.Itoa(pid), "cmdline"))
		if err != nil || len(raw) == 0 {
			return nil
		}
		return strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00")
	}), true
}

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
	return Proc{PID: pid, PPID: ppid, PGID: pgid, TPGID: tpgid, Comm: string(stat[open+1 : closing])}, true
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
