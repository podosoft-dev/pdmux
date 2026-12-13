package cli

import (
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

// startDetached starts the link outside this process's console and group, so it
// outlives `link install` and a closed terminal.
func startDetached(argv []string) (int, error) {
	command := exec.Command(argv[0], argv[1:]...)
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP}
	if err := command.Start(); err != nil {
		return 0, err
	}
	pid := command.Process.Pid
	_ = command.Process.Release()
	return pid, nil
}

// linkProcessAlive reports whether pid is still running AND is the link's
// binary. A pid file outlives its process and Windows reuses pids, so a stale
// one must never lead to stopping somebody else's program.
func linkProcessAlive(pid int, binary string) bool {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(handle)
	var code uint32
	if windows.GetExitCodeProcess(handle, &code) != nil || code != 259 { // STILL_ACTIVE
		return false
	}
	buffer := make([]uint16, windows.MAX_LONG_PATH)
	size := uint32(len(buffer))
	if windows.QueryFullProcessImageName(handle, 0, &buffer[0], &size) != nil {
		return false
	}
	image := windows.UTF16ToString(buffer[:size])
	return strings.EqualFold(filepath.Clean(image), filepath.Clean(binary))
}
