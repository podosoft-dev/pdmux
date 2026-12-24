package aicli

import (
	"os"
	"path/filepath"
	"testing"
)

func TestGuardsOfLinux(t *testing.T) {
	t.Run("[TC-PDAGENT-566] an error of a full disk is said as that, whatever it came up in", func(t *testing.T) {
		full, err := os.OpenFile("/dev/full", os.O_WRONLY, 0)
		if err != nil {
			t.Skip(err)
		}
		defer full.Close()
		_, err = full.Write([]byte("x"))
		if got := codeOf(fail(CodeDownload, "after 0 bytes: %w", err)); err == nil || got != CodeDisk {
			t.Errorf("%v is %q", err, got)
		}
	})

	t.Run("[TC-PDAGENT-569] a process of this account that cannot be looked into makes the whole unknown, another's does not", func(t *testing.T) {
		if os.Getuid() == 0 {
			t.Skip("root looks into everything")
		}
		proc := t.TempDir()
		// Another's: a folder of root's in which nothing can be read.
		if err := os.Symlink("/root", filepath.Join(proc, "10")); err != nil {
			t.Fatal(err)
		}
		if _, err := os.ReadFile("/root/cmdline"); !os.IsPermission(err) {
			t.Skipf("/root can be read here: %v", err)
		}
		if all, known := runningIn(proc); !known || len(all) != 1 {
			t.Errorf("%v %t", all, known)
		}
		own := filepath.Join(proc, "11")
		_ = os.Mkdir(own, 0o755)
		if err := os.WriteFile(filepath.Join(own, "cmdline"), []byte("x"), 0); err != nil {
			t.Fatal(err)
		}
		if _, known := runningIn(proc); known {
			t.Error("taken for known")
		}
	})

	t.Run("[TC-PDAGENT-573] a machine without an id goes by its name, and an id that was never made is none", func(t *testing.T) {
		dir := t.TempDir()
		write := func(name, text string) string {
			path := filepath.Join(dir, name)
			if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
			return path
		}
		const id = "0123456789abcdef0123456789abcdef"
		name, _ := os.Hostname()
		empty, unmade, made := write("empty", ""), write("unmade", "uninitialized\n"), write("made", id+"\n")
		if got := machineIDFrom(empty, unmade, made); got != id {
			t.Errorf("%q", got)
		}
		if got := machineIDFrom(empty, unmade, filepath.Join(dir, "none")); got != "host "+name {
			t.Errorf("%q", got)
		}
	})
}
