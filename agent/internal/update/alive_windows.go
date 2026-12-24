package update

import (
	"errors"

	"golang.org/x/sys/windows"
)

// processAlive answers "is that pid still there". Windows has no signal 0: asking for it
// fails for every pid, and an update lock left by an ended agent would never be cleared.
// As on the other systems, what cannot be told counts as alive.
func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return !errors.Is(err, windows.ERROR_INVALID_PARAMETER)
	}
	defer windows.CloseHandle(handle)
	var code uint32
	const stillActive = 259
	return windows.GetExitCodeProcess(handle, &code) != nil || code == stillActive
}
