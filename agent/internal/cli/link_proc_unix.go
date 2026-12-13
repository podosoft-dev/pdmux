//go:build !windows

package cli

import (
	"os"
	"os/exec"
	"strconv"
	"syscall"
)

// startDetached starts a process in its own session. Only Windows plans use it;
// a service manager starts the link elsewhere.
func startDetached(argv []string) (int, error) {
	command := exec.Command(argv[0], argv[1:]...)
	command.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := command.Start(); err != nil {
		return 0, err
	}
	pid := command.Process.Pid
	go func() { _ = command.Wait() }()
	return pid, nil
}

// linkProcessAlive reports whether pid runs binary (Linux reads /proc; elsewhere
// only whether pid exists).
func linkProcessAlive(pid int, binary string) bool {
	if syscall.Kill(pid, 0) != nil {
		return false
	}
	if target, err := os.Readlink("/proc/" + strconv.Itoa(pid) + "/exe"); err == nil {
		return target == binary || target == binary+" (deleted)"
	}
	return true
}
