//go:build !windows

package fs

import (
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestResolveFifo(t *testing.T) {
	dir, root := home(t)
	base := filepath.Join(dir, "project")
	resolve := func(base, candidate string) (string, bool) { return Resolve(root, []string{dir}, base, candidate) }
	t.Run("[TC-PDFILE-027] a FIFO is null and is not opened", func(t *testing.T) {
		fifo := filepath.Join(dir, "project", "pipe")
		if err := syscall.Mkfifo(fifo, 0o600); err != nil {
			t.Fatal(err)
		}
		done := make(chan bool, 1)
		go func() { _, ok := resolve(base, "pipe"); done <- ok }()
		select {
		case ok := <-done:
			if ok {
				t.Error("a FIFO resolved as a file")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("resolving a FIFO blocked: it was opened")
		}
	})

}
