//go:build darwin

package activity

import (
	"bytes"
	"encoding/binary"
	"errors"
	"strconv"

	"golang.org/x/sys/unix"
)

// Snapshot reads the process table through sysctl. ok is false when it
// cannot be read.
func Snapshot() (Table, bool) {
	kinfos, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, false
	}
	procs := make([]Proc, 0, len(kinfos))
	for _, k := range kinfos {
		name := k.Proc.P_comm[:]
		if end := bytes.IndexByte(name, 0); end >= 0 {
			name = name[:end]
		}
		tpgid := int(k.Eproc.Tpgid)
		if tpgid < 0 {
			tpgid = 0
		}
		procs = append(procs, Proc{
			PID: int(k.Proc.P_pid), PPID: int(k.Eproc.Ppid), PGID: int(k.Eproc.Pgid), TPGID: tpgid,
			Comm: string(name), Start: startText(k.Proc.P_starttime), Zombie: k.Proc.P_stat == stateZombie,
		})
	}
	return newSnapshot(procs, procArgs), true
}

// ParentOf reads one process's parent through sysctl, without reading the rest
// of the table. ok is false for a process that is gone or cannot be read.
func ParentOf(pid int) (int, bool) {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || k == nil || int(k.Proc.P_pid) != pid {
		return 0, false
	}
	return int(k.Eproc.Ppid), true
}

// CommOf reads one process's name (Proc.Comm), "" for one that is gone or cannot be read.
func CommOf(pid int) string {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || k == nil || int(k.Proc.P_pid) != pid {
		return ""
	}
	name, _, _ := bytes.Cut(k.Proc.P_comm[:], []byte{0})
	return string(name)
}

// ArgvOf reads one process's arguments, nil for one that is gone or cannot be read.
func ArgvOf(pid int) []string { return procArgs(pid) }

// procArgs reads kern.procargs2: argc, the executable path, padding, then argc
// NUL-terminated arguments.
func procArgs(pid int) []string {
	raw, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil || len(raw) < 4 {
		return nil
	}
	argc := int(binary.LittleEndian.Uint32(raw[:4]))
	rest := raw[4:]
	end := bytes.IndexByte(rest, 0)
	if end < 0 {
		return nil
	}
	rest = rest[end:]
	for len(rest) > 0 && rest[0] == 0 {
		rest = rest[1:]
	}
	argv := make([]string, 0, argc)
	for len(argv) < argc && len(rest) > 0 {
		end := bytes.IndexByte(rest, 0)
		if end < 0 {
			argv = append(argv, string(rest))
			break
		}
		argv = append(argv, string(rest[:end]))
		rest = rest[end+1:]
	}
	return argv
}

// processStart is when pid started, from the kernel's process record: the same
// for the whole life of the process, and different for a later process given
// the same pid.
func processStart(pid int) (string, bool) {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || k == nil || int(k.Proc.P_pid) != pid {
		return "", false
	}
	return startText(k.Proc.P_starttime), true
}

// stateZombie is SZOMB of sys/proc.h: ended, and waiting for its parent to ask how.
const stateZombie = 5

func startText(start unix.Timeval) string {
	return strconv.FormatInt(int64(start.Sec), 10) + "." + strconv.FormatInt(int64(start.Usec), 10)
}

// Started is when pid started (Proc.Start), and "" for a process that is gone or has
// ended and waits for its parent. An error says that it could not be read, which is
// neither.
func Started(pid int) (string, error) {
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	// EIO is x/sys's word for an answer without a process in it.
	if errors.Is(err, unix.EIO) || errors.Is(err, unix.ESRCH) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if int(k.Proc.P_pid) != pid || k.Proc.P_stat == stateZombie {
		return "", nil
	}
	return startText(k.Proc.P_starttime), nil
}
