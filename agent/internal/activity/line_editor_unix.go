//go:build linux || darwin

package activity

import "golang.org/x/sys/unix"

// lineModeOf opens the terminal at path without taking it or waiting for it, and
// asks for its mode.
func lineModeOf(path string, request uint) (lineMode, ok bool) {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOCTTY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return false, false
	}
	defer unix.Close(fd)
	mode, err := unix.IoctlGetTermios(fd, request)
	if err != nil {
		return false, false
	}
	return mode.Lflag&unix.ICANON != 0, true
}
