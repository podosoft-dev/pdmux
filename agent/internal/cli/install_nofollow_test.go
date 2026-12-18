package cli

import (
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"testing"
)

// A system install runs as root and writes into folders it gives to the service's account,
// which can put a link at any name in them. These run unprivileged: the owner they name is
// the account running the test, and what they check is that nothing outside the folder is
// written, given a mode, or given an owner.

func currentOwner(t *testing.T) FileOwner {
	t.Helper()
	me, err := user.Current()
	if err != nil {
		t.Skip(err)
	}
	return FileOwner{User: me.Username}
}

// outsideFile is a file the service's account must not be able to reach through root.
func outsideFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(path, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o640); err != nil {
		t.Fatal(err)
	}
	return path
}

func assertUntouched(t *testing.T, path string) {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(path); string(data) != "outside" || info.Mode() != 0o640 {
		t.Fatalf("the file outside was changed: %q %v", data, info.Mode())
	}
}

func assertRegular(t *testing.T, path, content string, mode fs.FileMode) {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != mode {
		t.Fatalf("%s is %v, want a regular file %04o", path, info.Mode(), mode)
	}
	if data, _ := os.ReadFile(path); string(data) != content {
		t.Fatalf("%s = %q, want %q", path, data, content)
	}
}

func plant(t *testing.T, link, target string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func TestInstallDoesNotFollowLinks(t *testing.T) {
	t.Run("[TC-PDAGENT-515] the binary copy writes through no link beside it or at its name", func(t *testing.T) {
		dir, outside, owner := t.TempDir(), outsideFile(t), currentOwner(t)
		source, dest := filepath.Join(t.TempDir(), "agent"), filepath.Join(dir, "pdmux-agent")
		if err := os.WriteFile(source, []byte("agent 2"), 0o755); err != nil {
			t.Fatal(err)
		}
		// The name the copy used to write to, and the binary's own name.
		plant(t, dest+".new", outside)
		plant(t, dest, outside)
		if err := copyFile(source, dest, 0o755, owner); err != nil {
			t.Fatalf("copyFile: %v", err)
		}
		assertUntouched(t, outside)
		assertRegular(t, dest, "agent 2", 0o755)
	})

	t.Run("[TC-PDAGENT-515] the config write replaces a link at its name and writes nothing it points at", func(t *testing.T) {
		dir, outside, owner := t.TempDir(), outsideFile(t), currentOwner(t)
		path := filepath.Join(dir, "agent.json")
		plant(t, path, outside)
		if err := writeFile(path, `{"token": "new"}`, 0o600, owner); err != nil {
			t.Fatalf("writeFile: %v", err)
		}
		assertUntouched(t, outside)
		assertRegular(t, path, `{"token": "new"}`, 0o600)
		if entries, _ := os.ReadDir(filepath.Dir(outside)); len(entries) != 1 {
			t.Fatalf("a file was left beside the outside file: %v", entries)
		}
	})

	t.Run("[TC-PDAGENT-515] files get their owner before the rename and are never chowned by name", func(t *testing.T) {
		dir, owner := t.TempDir(), currentOwner(t)
		source := filepath.Join(t.TempDir(), "agent")
		if err := os.WriteFile(source, []byte("agent 2"), 0o755); err != nil {
			t.Fatal(err)
		}
		folder, config, binary := filepath.Join(dir, "etc"), filepath.Join(dir, "etc", "agent.json"), filepath.Join(dir, "etc", "pdmux-agent")
		plan := InstallPlan{Actions: []InstallAction{
			{Kind: ActionMkdir, Path: folder, Mode: 0o700, Owner: owner.User, EnforceMode: true},
			{Kind: ActionWrite, Path: config, Content: "{}", Mode: 0o600, Owner: owner.User},
			{Kind: ActionCopy, Path: binary, Source: source, Mode: 0o755, Owner: owner.User},
		}}
		var chowned []string
		io := DefaultInstallIO()
		io.Chown = func(path, _, _ string) error {
			chowned = append(chowned, path)
			return nil
		}
		if err := ApplyPlan(plan, io); err != nil {
			t.Fatalf("ApplyPlan: %v", err)
		}
		// A chown by name after the rename follows a link put there in between.
		if !slices.Equal(chowned, []string{folder}) {
			t.Fatalf("chowned by name: %v, want only the folder", chowned)
		}
		assertRegular(t, config, "{}", 0o600)
		assertRegular(t, binary, "agent 2", 0o755)
	})
}
