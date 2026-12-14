//go:build linux

package activity

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestProcStat(t *testing.T) {
	t.Run("[TC-PDAUTO-002] a name with spaces and parentheses does not shift the fields", func(t *testing.T) {
		dir := t.TempDir()
		write := func(pid, stat, cmdline string) {
			if err := os.MkdirAll(filepath.Join(dir, pid), 0o755); err != nil {
				t.Fatal(err)
			}
			_ = os.WriteFile(filepath.Join(dir, pid, "stat"), []byte(stat), 0o644)
			_ = os.WriteFile(filepath.Join(dir, pid, "cmdline"), []byte(cmdline), 0o644)
		}
		write("42", "42 (npm run (dev)) S 7 42 42 34816 42 4194304 0 0", "npm run dev\x00")
		write("7", "7 (bash) S 1 7 7 34816 42 4194304", "-bash\x00")
		write("self", "not a pid", "")
		table, ok := snapshotProc(dir)
		if !ok {
			t.Fatal("fixture unreadable")
		}
		proc, ok := table.Proc(42)
		if !ok || proc.Comm != "npm run (dev)" || proc.PPID != 7 || proc.PGID != 42 || proc.TPGID != 42 {
			t.Fatalf("parsed %+v", proc)
		}
		if argv := table.Argv(42); len(argv) != 1 || argv[0] != "npm run dev" {
			t.Fatalf("argv %q", argv)
		}
	})
}

func TestParentOf(t *testing.T) {
	t.Run("[TC-PDAGENT-200] reads one process's parent, and nothing for a process that is gone", func(t *testing.T) {
		if parent, ok := ParentOf(os.Getpid()); !ok || parent != os.Getppid() {
			t.Errorf("ParentOf(self) = %d %v, want %d", parent, ok, os.Getppid())
		}
		if _, ok := ParentOf(1 << 30); ok {
			t.Error("a process that does not exist has a parent")
		}
	})
}

func TestServerIdentity(t *testing.T) {
	t.Run("[TC-PDAUTO-076] a server is its pid and its start, so a pid used again is another server", func(t *testing.T) {
		// Field 22 is starttime; the name before it holds spaces and parentheses.
		stat := []byte("4100 (tmux: server (x)) S 1 4100 4100 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 987654 9000 300")
		if started, ok := startField(stat); !ok || started != "987654" {
			t.Fatalf("start %q %v", started, ok)
		}
		if _, ok := startField([]byte("4100 (tmux) S 1 4100")); ok {
			t.Fatal("a short line gave a start")
		}
		self := ServerIdentity(os.Getpid())
		if !strings.HasPrefix(self, strconv.Itoa(os.Getpid())+".") || self != ServerIdentity(os.Getpid()) {
			t.Fatalf("identity %q", self)
		}
		if ServerIdentity(0) != "" {
			t.Fatal("no pid named a server")
		}
	})
}
