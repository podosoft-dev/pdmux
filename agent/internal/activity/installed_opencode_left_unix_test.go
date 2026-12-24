//go:build unix

package activity

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestOpenCodeLeftFoldersAndLinks(t *testing.T) {
	// write makes each file below root with its folders.
	write := func(t *testing.T, root string, files ...string) {
		t.Helper()
		for _, name := range files {
			path := filepath.Join(root, name)
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte("1"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}

	t.Run("[TC-PDAGENT-597] a program that outlives its killed agent keeps the folder until it ends", func(t *testing.T) {
		stateDir, home := t.TempDir(), t.TempDir()
		program := filepath.Join(t.TempDir(), "opencode")
		// It says who it is and stays, as an opencode that hangs.
		text := "#!/bin/sh\necho $$ >\"$HOME/pid.new\"\n/bin/mv \"$HOME/pid.new\" \"$HOME/pid\"\nexec /bin/sleep 30\n"
		if err := os.WriteFile(program, []byte(text), 0o755); err != nil {
			t.Fatal(err)
		}
		agent := agentLooking(home, stateDir, program)
		if err := agent.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = agent.Process.Kill() })
		var pid int
		for until := time.Now().Add(4 * time.Second); pid == 0; time.Sleep(10 * time.Millisecond) {
			said, _ := os.ReadFile(filepath.Join(home, "pid"))
			pid, _ = strconv.Atoi(strings.TrimSpace(string(said)))
			if time.Now().After(until) {
				t.Fatal("the program did not start")
			}
		}
		running := true
		end := func() {
			if running {
				running = false
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
		t.Cleanup(end)
		_ = agent.Process.Kill()
		_ = agent.Wait()
		used := lookFolders(stateDir)
		if len(used) != 1 {
			t.Fatalf("there are %v", used)
		}
		old := time.Now().Add(-2 * time.Hour)
		if err := os.Chtimes(used[0], old, old); err != nil {
			t.Fatal(err)
		}
		lookWith(t.Context(), t.TempDir(), stateDir, "", nil)
		if left := lookFolders(stateDir); len(left) != 1 {
			t.Fatalf("the folder of a running program went: %v", left)
		}
		end()
		// The lock is given up when the ended program's files are closed, a moment later.
		for until := time.Now().Add(5 * time.Second); len(lookFolders(stateDir)) != 0; time.Sleep(10 * time.Millisecond) {
			if time.Now().After(until) {
				t.Fatalf("there are still %v", lookFolders(stateDir))
			}
			lookWith(t.Context(), t.TempDir(), stateDir, "", nil)
		}
	})

	t.Run("[TC-PDAGENT-599] what the agent did not make stays, links and where they point too", func(t *testing.T) {
		stateDir, elsewhere := t.TempDir(), t.TempDir()
		// Each would pass for a left folder if its name or its kind were not looked at.
		for _, name := range []string{openCodeFolder, openCodeFolder + "notes", openCodeFolder + "1x", "my-" + openCodeFolder + "2"} {
			leftFolder(t, stateDir, name, 2*time.Hour, map[string]string{openCodeLockName: "1"})
		}
		write(t, elsewhere, openCodeLockName, "kept")
		write(t, stateDir, openCodeFolder+"5")
		if err := os.Symlink(elsewhere, filepath.Join(stateDir, openCodeFolder+"6")); err != nil {
			t.Fatal(err)
		}
		old := time.Now().Add(-2 * time.Hour)
		for _, path := range []string{filepath.Join(stateDir, openCodeFolder+"5"), elsewhere} {
			if err := os.Chtimes(path, old, old); err != nil {
				t.Fatal(err)
			}
		}
		before, there := tree(t, stateDir), tree(t, elsewhere)
		lookWith(t.Context(), t.TempDir(), stateDir, "", nil)
		if after := tree(t, stateDir); after != before {
			t.Errorf("the state folder is\n%s\nwas\n%s", after, before)
		}
		if after := tree(t, elsewhere); after != there {
			t.Errorf("where the link points is\n%s\nwas\n%s", after, there)
		}
	})

	t.Run("[TC-PDAGENT-600] removing a left folder changes nothing that its links point to", func(t *testing.T) {
		stateDir, home, managed := t.TempDir(), t.TempDir(), t.TempDir()
		write(t, home, ".config/opencode/opencode.json", ".config/opencode/plugins/mine.js", ".config/keys/one", ".opencode/bin/opencode")
		write(t, managed, "plugins/theirs.js")
		_, held, _, _ := openCodeEnv([]string{"HOME=" + home, "OPENCODE_TEST_MANAGED_CONFIG_DIR=" + managed}, stateDir)
		if held == nil {
			t.Fatal("no look")
		}
		// What a killed agent leaves: the folder, and nobody at its lock.
		if err := held.Close(); err != nil {
			t.Fatal(err)
		}
		folder := filepath.Dir(held.Name())
		if info, err := os.Lstat(folder); err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("the look's folder is %v, %v", info, err)
		}
		for _, link := range []string{"config/keys", "config/opencode/plugins", "home/.opencode/bin", "managed/plugins"} {
			if info, err := os.Lstat(filepath.Join(folder, link)); err != nil || info.Mode()&os.ModeSymlink == 0 {
				t.Fatalf("%s is no link: %v, %v", link, info, err)
			}
		}
		before, theirs := tree(t, home), tree(t, managed)
		lookWith(t.Context(), t.TempDir(), stateDir, "", nil)
		if left := lookFolders(stateDir); len(left) != 0 {
			t.Fatalf("there are still %v", left)
		}
		if after := tree(t, home); after != before {
			t.Errorf("the person's files are\n%s\nwere\n%s", after, before)
		}
		if after := tree(t, managed); after != theirs {
			t.Errorf("the administrator's files are\n%s\nwere\n%s", after, theirs)
		}
	})
}
