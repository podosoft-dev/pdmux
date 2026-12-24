package collect

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// These ask the machine the test runs on, through the same readers a heartbeat uses.
func TestNativeReadersOnWindows(t *testing.T) {
	t.Run("[TC-PDAGENT-578][TC-PDAGENT-580] every reading but the load average is there", func(t *testing.T) {
		meter := NewCPUMeter(CPUMeterOptions{})
		if first := Resource(context.Background(), ResourceReaders{CPU: meter}); first.CPUPct != nil {
			t.Fatalf("the first CPU sample was reported as %d", *first.CPUPct)
		}
		time.Sleep(300 * time.Millisecond)
		got := Resource(context.Background(), ResourceReaders{CPU: meter})
		if got.CPUPct == nil || *got.CPUPct < 0 || *got.CPUPct > 100 {
			t.Fatalf("cpu = %v", got.CPUPct)
		}
		if got.MemTotalBytes == nil || *got.MemTotalBytes < 1<<30 || *got.MemUsedBytes <= 0 || *got.MemUsedBytes > *got.MemTotalBytes {
			t.Fatalf("memory = %v of %v", got.MemUsedBytes, got.MemTotalBytes)
		}
		if got.DiskTotalBytes == nil || *got.DiskTotalBytes < 1<<30 || *got.DiskUsedBytes <= 0 || *got.DiskUsedBytes > *got.DiskTotalBytes {
			t.Fatalf("disk = %v of %v", got.DiskUsedBytes, got.DiskTotalBytes)
		}
		if got.UptimeSec == nil || *got.UptimeSec <= 0 {
			t.Fatalf("uptime = %v", got.UptimeSec)
		}
		if got.Load1 != nil || got.SwapPct != nil {
			t.Fatalf("load = %v, swap = %v: Windows has neither", got.Load1, got.SwapPct)
		}
		if ReadDisk(context.Background(), `Q:\no-such-drive`, 0) != nil {
			t.Fatal("a drive that is not there was measured")
		}
	})

	t.Run("[TC-PDAGENT-579][TC-PDAGENT-580] finds this test's own ports, by name", func(t *testing.T) {
		self, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		for _, address := range []string{"127.0.0.1:0", "[::1]:0"} {
			listener, err := net.Listen("tcp", address)
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			port := listener.Addr().(*net.TCPAddr).Port
			reading := readNativeListeners()
			if !reading.Supported {
				t.Fatal("the list was not read")
			}
			found := false
			for _, item := range reading.Listeners {
				if item.Port == port {
					found = strings.EqualFold(item.Process, filepath.Base(self)) && item.LoopbackOnly
				}
			}
			if !found && reading.Dropped == 0 {
				t.Fatalf("%s is not in %+v", listener.Addr(), reading.Listeners)
			}
		}
	})
}
