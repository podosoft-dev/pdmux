//go:build !windows

package update

import (
	"os/exec"
	"syscall"
)

// ownGroup gives command a process group of its own, which is killed as a whole when the
// command's context is over.
func ownGroup(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	command.Cancel = func() error { return syscall.Kill(-command.Process.Pid, syscall.SIGKILL) }
}
