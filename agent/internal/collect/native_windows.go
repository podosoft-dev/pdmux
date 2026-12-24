package collect

// What the Windows API says about this host. No process is started for any of it: a
// heartbeat every few seconds must not cost more than what it measures.

import (
	"math"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32                 = windows.NewLazySystemDLL("kernel32.dll")
	procGetSystemTimes       = kernel32.NewProc("GetSystemTimes")
	procGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")
	procGetExtendedTCPTable  = windows.NewLazySystemDLL("iphlpapi.dll").NewProc("GetExtendedTcpTable")
)

// readNativeCPUTimes is the time all cores have spent, and spent idle, since boot.
func readNativeCPUTimes() *cpuSample {
	var idle, kernel, user windows.Filetime
	ok, _, _ := procGetSystemTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user)))
	if ok == 0 {
		return nil
	}
	// The kernel's time includes the idle time.
	return &cpuSample{total: ticks(kernel) + ticks(user), idle: ticks(idle)}
}

func ticks(value windows.Filetime) int64 {
	return int64(value.HighDateTime)<<32 | int64(value.LowDateTime)
}

// memoryStatusEx is MEMORYSTATUSEX.
type memoryStatusEx struct {
	length                                                           uint32
	load                                                             uint32
	totalPhys, availPhys, totalPageFile, availPageFile, totalVirtual uint64
	availVirtual, availExtendedVirtual                               uint64
}

func readNativeMemory() *MemoryReading {
	status := memoryStatusEx{}
	status.length = uint32(unsafe.Sizeof(status))
	if ok, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&status))); ok == 0 {
		return nil
	}
	used, total, ok := usedOf(status.totalPhys, status.availPhys)
	if !ok {
		return nil
	}
	return &MemoryReading{UsedBytes: used, TotalBytes: total, Pct: clampPct(float64(used) * 100 / float64(total))}
}

// readNativeDisk reads the drive Windows is on when path is empty or "/".
func readNativeDisk(path string) *DiskReading {
	if path == "" || path == "/" {
		drive := os.Getenv("SystemDrive")
		if drive == "" {
			drive = "C:"
		}
		path = drive + `\`
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil
	}
	var total, free uint64
	if windows.GetDiskFreeSpaceEx(name, nil, &total, &free) != nil {
		return nil
	}
	used, all, ok := usedOf(total, free)
	if !ok {
		return nil
	}
	return &DiskReading{UsedBytes: used, TotalBytes: all, Pct: clampPct(float64(used) * 100 / float64(all))}
}

func usedOf(total, free uint64) (used, all int64, ok bool) {
	if total == 0 || total > math.MaxInt64 || free > total {
		return 0, 0, false
	}
	return int64(total - free), int64(total), true
}

func readNativeUptimeSec() (int64, bool) {
	return int64(windows.DurationSinceBoot().Seconds()), true
}

func readNativeListeners() ListenerReading {
	return tableReading(tcpTable(windows.AF_INET), tcpTable(windows.AF_INET6), processNames())
}

// tcpTable is the listening sockets of one address family, nil when they cannot be read.
func tcpTable(family uintptr) []byte {
	const ownerPIDListener = 3 // TCP_TABLE_OWNER_PID_LISTENER
	size := uint32(16 * 1024)
	// The table can grow between two calls, so the size it asks for is tried a few times.
	for range 5 {
		buffer := make([]byte, size)
		code, _, _ := procGetExtendedTCPTable.Call(uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(&size)), 0, family, ownerPIDListener, 0)
		switch windows.Errno(code) {
		case 0:
			return buffer
		case windows.ERROR_INSUFFICIENT_BUFFER:
			size += 4 * 1024
		default:
			return nil
		}
	}
	return nil
}

// processNames is the program of every process. The snapshot names the processes of other
// accounts too, which opening each of them would not.
func processNames() map[uint32]string {
	names := map[uint32]string{}
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return names
	}
	defer windows.CloseHandle(snapshot)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		names[entry.ProcessID] = windows.UTF16ToString(entry.ExeFile[:])
	}
	return names
}
