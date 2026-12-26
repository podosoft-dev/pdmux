//go:build darwin

package activity

import (
	"bytes"
	"encoding/binary"
	"strings"

	"golang.org/x/sys/unix"
)

// stateStopped is SSTOP of sys/proc.h.
const stateStopped = 4

// InFront is whether pid has its terminal: it is not stopped, and not behind another job of
// the shell. A process in no terminal, and one that cannot be read, is not said to be behind.
func InFront(pid int) bool {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || k == nil || int(k.Proc.P_pid) != pid {
		return true
	}
	return inFront(int(k.Eproc.Pgid), int(k.Eproc.Tpgid), k.Proc.P_stat == stateStopped)
}

// ProgramOf is the file pid runs, "" when it cannot be read.
func ProgramOf(pid int) string {
	program, _ := startedWith(pid)
	return program
}

// EnvOf is one variable of the environment pid was started with, "" for none. known is false
// when the system does not show the environment, as macOS does for some programs.
func EnvOf(pid int, name string) (value string, known bool) {
	_, env := startedWith(pid)
	return envOf(env, name), len(env) > 0
}

// startedWith reads the program and the environment out of kern.procargs2 (procArgs).
func startedWith(pid int) (program string, env []string) {
	raw, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil || len(raw) < 4 {
		return "", nil
	}
	argc := int(binary.LittleEndian.Uint32(raw[:4]))
	path, rest, _ := bytes.Cut(raw[4:], []byte{0})
	words := strings.Split(string(bytes.TrimLeft(rest, "\x00")), "\x00")
	for _, word := range words[min(argc, len(words)):] {
		if word == "" {
			break // What follows is the system's own.
		}
		env = append(env, word)
	}
	return string(path), env
}
