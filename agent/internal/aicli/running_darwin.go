package aicli

import (
	"bytes"
	"encoding/binary"

	"golang.org/x/sys/unix"
)

// running is every process with the paths it was started by: the file that was run and the
// arguments. The system tells them of this account's processes only.
func running() ([]process, bool) {
	all, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, false
	}
	var out []process
	for _, one := range all {
		pid := int(one.Proc.P_pid)
		raw, err := unix.SysctlRaw("kern.procargs2", pid)
		if err != nil || len(raw) < 4 {
			continue
		}
		out = append(out, process{pid: pid, paths: startedBy(raw)})
	}
	return out, true
}

// startedBy reads argc, the path that was run, padding, and argc arguments. ⚠ NOTHING AFTER
// THEM: what follows is the environment.
func startedBy(raw []byte) []string {
	left := int(binary.LittleEndian.Uint32(raw[:4]))
	file, rest, ok := bytes.Cut(raw[4:], []byte{0})
	if !ok {
		return nil
	}
	out := []string{string(file)}
	rest = bytes.TrimLeft(rest, "\x00")
	for ; left > 0 && len(rest) > 0; left-- {
		var arg []byte
		arg, rest, _ = bytes.Cut(rest, []byte{0})
		out = append(out, string(arg))
	}
	return out
}
