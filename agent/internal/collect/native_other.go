//go:build !windows

package collect

// Never called: the readers ask for these on Windows only.

func readNativeCPUTimes() *cpuSample       { return nil }
func readNativeMemory() *MemoryReading     { return nil }
func readNativeDisk(string) *DiskReading   { return nil }
func readNativeUptimeSec() (int64, bool)   { return 0, false }
func readNativeListeners() ListenerReading { return tableReading(nil, nil, nil) }
