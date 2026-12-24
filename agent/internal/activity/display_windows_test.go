package activity

import (
	"os"
	"testing"
)

func TestWindowsDisplaySnapshot(t *testing.T) {
	t.Run("[TC-PDHOST-132] the snapshot can confirm a live process and its creation time", func(t *testing.T) {
		tree := snapshotDisplayTree()
		if tree == nil || tree.names[os.Getpid()] == "" || tree.started(os.Getpid()) <= 0 {
			t.Fatal("could not verify this process")
		}
	})
}
