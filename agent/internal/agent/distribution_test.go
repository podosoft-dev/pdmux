package agent

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDistributionID(t *testing.T) {
	t.Run("[TC-PDHOST-130] only a Linux release ID is a distribution hint", func(t *testing.T) {
		root := t.TempDir()
		put := func(dir, contents string) {
			t.Helper()
			if err := os.MkdirAll(filepath.Join(root, dir), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, dir, "os-release"), []byte(contents), 0600); err != nil {
				t.Fatal(err)
			}
		}
		if distributionID("linux", root) != nil {
			t.Fatal("missing files")
		}
		put("usr/lib", "ID='fedora'\n")
		if id := distributionID("linux", root); id == nil || *id != "fedora" {
			t.Fatal("missing fallback")
		}
		put("etc", "NAME=Private\nID=\"opensuse-leap\"\nID_LIKE=suse\n")
		if id := distributionID("linux", root); id == nil || *id != "opensuse-leap" {
			t.Fatal("wrong ID")
		}
		if distributionID("windows", root) != nil || distributionID("darwin", root) != nil {
			t.Fatal("not a Linux host")
		}
		for _, bad := range []string{"ID_LIKE=debian", "ID=$(whoami)", "ID=bad/path", "ID=Fedora", "ID=" + strings.Repeat("x", 65), "ID=debian\n" + strings.Repeat("a", 65536)} {
			put("etc", bad)
			if distributionID("linux", root) != nil {
				t.Fatal("accepted unsafe release file")
			}
		}
	})
}
