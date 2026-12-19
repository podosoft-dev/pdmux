//go:build !linux && !darwin

package jobs

import (
	"io"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// Supported: nothing here can find every process a command started, so a job could not be
// ended, and is not offered.
const Supported = false

// Argument is what makes the binary a supervisor where there is one.
const Argument = "job"

func detach(*exec.Cmd) {}

func (p process) signal(syscall.Signal) {}

func endTree(process, time.Duration) bool { return false }

func lockFolder(string, bool) *os.File { return nil }

// Supervise is for no one on this platform.
func Supervise(string, io.Reader, io.Writer) int { return 2 }
