//go:build !windows

package agent

import (
	"os/exec"
	"syscall"
)

// ownGroup starts command in a process group of its own, for endGroup.
func ownGroup(command *exec.Cmd) { command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }

// endGroup kills command and whatever it started that is still in its group.
func endGroup(command *exec.Cmd) { _ = syscall.Kill(-command.Process.Pid, syscall.SIGKILL) }

// ownSession starts command in a session of its own, which has no terminal.
func ownSession(command *exec.Cmd) { command.SysProcAttr = &syscall.SysProcAttr{Setsid: true} }
