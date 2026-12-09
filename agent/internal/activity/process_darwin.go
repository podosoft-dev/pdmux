//go:build darwin

package activity

import (
	"bytes"
	"encoding/binary"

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
			Comm: string(name),
		})
	}
	return newSnapshot(procs, procArgs), true
}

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
