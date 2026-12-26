//go:build windows

package agent

import "os/exec"

func ownGroup(*exec.Cmd) {}

func endGroup(command *exec.Cmd) { _ = command.Process.Kill() }

func ownSession(*exec.Cmd) {}
