package activity

import (
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Take one snapshot per heartbeat. Only open processes along the root shell's
// branch. A process born after the snapshot began could be reusing a PID.
func snapshotDisplayTree() *displayTree {
	before := time.Now().UnixNano()
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snapshot)
	tree := &displayTree{names: map[int]string{}, children: map[int][]int{}}
	tree.started = func(pid int) int64 {
		process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, uint32(pid))
		if err != nil {
			return 0
		}
		defer windows.CloseHandle(process)
		var creation, exit, kernel, user windows.Filetime
		if windows.GetProcessTimes(process, &creation, &exit, &kernel, &user) != nil || creation.Nanoseconds() > before {
			return 0
		}
		if state, err := windows.WaitForSingleObject(process, 0); err != nil || state != uint32(windows.WAIT_TIMEOUT) {
			return 0
		}
		return creation.Nanoseconds()
	}
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		pid, parent := int(entry.ProcessID), int(entry.ParentProcessID)
		tree.names[pid] = windows.UTF16ToString(entry.ExeFile[:])
		tree.children[parent] = append(tree.children[parent], pid)
	}
	if err != windows.ERROR_NO_MORE_FILES {
		return nil
	}
	return tree
}
