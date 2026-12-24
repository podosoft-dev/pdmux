//go:build !windows

package cli

import (
	"context"
	"errors"
	"io"
	"time"
)

// systemd and launchd start the agent again here; only Windows needs a supervisor of ours.
var errNoSupervisor = errors.New("only Windows runs the agent under this supervisor")

func lockSupervisor(string) (func(), error) { return nil, errNoSupervisor }

func agentStarter(superviseArgs, io.Writer) (func(context.Context) error, error) {
	return nil, errNoSupervisor
}

func defaultWindowsSystem() WindowsSystem {
	return WindowsSystem{
		Elevated:      func() bool { return false },
		AccountSID:    func() (string, error) { return "", errNoSupervisor },
		Tasks:         func(...string) (string, error) { return "", errNoSupervisor },
		TaskExists:    func(string) bool { return false },
		CanChangeTask: func(string) bool { return false },
		Alive:         func(int, string) bool { return false },
		CanStop:       func(int) bool { return false },
		Stop:          func(int) error { return errNoSupervisor },
		RunsFrom:      func(string) bool { return false },
		RemoveLater:   func(string) error { return errNoSupervisor },
		Sleep:         time.Sleep,
	}
}
