//go:build unix

package agent

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestDispatchStartFolderTrustLstat(t *testing.T) {
	_, project := ownHome(t)

	t.Run("[TC-PDAGENT-297] it never opens what it finds: a FIFO, an unreadable file and a broken link count, and a folder it cannot look in waits", func(t *testing.T) {
		folder := project(t)
		if err := syscall.Mkfifo(filepath.Join(folder, ".mcp.json"), 0o600); err != nil {
			t.Fatal(err)
		}
		place(t, folder, ".claude/settings.json")
		if err := os.Chmod(filepath.Join(folder, ".claude", "settings.json"), 0); err != nil {
			t.Fatal(err)
		}
		done := make(chan protocol.DispatchResult, 1)
		go func() {
			result, _ := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder))
			done <- result
		}()
		select {
		case result := <-done:
			if result.Code != "START_WAITING" || !slices.Equal(result.FolderTrustDeclares, []string{"settings", "mcp"}) {
				t.Fatalf("a FIFO and an unreadable file: %+v", result)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("the start hung on the FIFO: something opened it")
		}

		linked := project(t)
		if err := os.Symlink(filepath.Join(linked, "gone"), filepath.Join(linked, ".mcp.json")); err != nil {
			t.Fatal(err)
		}
		if result, keys := startIn(t, linked, trustQuestion(t, "cl-folder-trust", linked)); len(keys) != 0 || !slices.Equal(result.FolderTrustDeclares, []string{"mcp"}) {
			t.Fatalf("a broken link: keys %q, result %+v", keys, result)
		}

		// Any entry called .claude counts, a file too: the look goes by name (lookBelow).
		plain := project(t)
		place(t, plain, ".claude")
		if result, keys := startIn(t, plain, trustQuestion(t, "cl-folder-trust", plain)); result.Code != "START_WAITING" || len(keys) != 0 || !slices.Equal(result.FolderTrustDeclares, []string{"settings"}) {
			t.Fatalf("a file called .claude: keys %q, result %+v", keys, result)
		}

		if os.Geteuid() == 0 {
			t.Skip("root looks in any folder")
		}
		shut := project(t)
		place(t, shut, ".claude/")
		if err := os.Chmod(filepath.Join(shut, ".claude"), 0); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(filepath.Join(shut, ".claude"), 0o755) })
		result, keys := startIn(t, shut, trustQuestion(t, "cl-folder-trust", shut))
		if result.Code != "START_WAITING" || len(keys) != 0 || !strings.Contains(result.Message, "could not be looked in") {
			t.Fatalf("a folder it cannot look in: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-313] a folder below it that cannot be read, or a FIFO put where a folder was, waits and hangs nothing", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root reads any folder")
		}
		folder := project(t)
		place(t, folder, "src/inner/")
		if err := os.Chmod(filepath.Join(folder, "src", "inner"), 0); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(filepath.Join(folder, "src", "inner"), 0o755) })
		result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder))
		if result.Code != "START_WAITING" || len(keys) != 0 || deref(result.FolderTrustWhy) != "unlooked" || !strings.Contains(result.Message, "a folder below it could not be read") {
			t.Fatalf("an unreadable folder below: keys %q, result %+v", keys, result)
		}
		fifo := project(t)
		if err := syscall.Mkfifo(filepath.Join(fifo, "pipe"), 0o600); err != nil {
			t.Fatal(err)
		}
		done := make(chan belowLook, 1)
		go func() { done <- lookBelow(fifo, lookBelowEntries, lookBelowFor) }()
		select {
		case look := <-done:
			if look.unlooked != "" || len(look.in)+len(look.below) != 0 {
				t.Fatalf("a FIFO is an entry like any other: %+v", look)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("the look hung on a FIFO")
		}
		// A FIFO at a folder's name is refused when opened, never waited on.
		opened := make(chan error, 1)
		go func() {
			file, err := openFolder(filepath.Join(fifo, "pipe"))
			if err == nil {
				file.Close()
			}
			opened <- err
		}()
		select {
		case err := <-opened:
			if err == nil {
				t.Fatal("a FIFO was opened as a folder")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("opening a FIFO as a folder waited for a writer")
		}
		// So is a link put where a folder was listed: the look never follows one.
		place(t, fifo, "real/")
		if err := os.Symlink(filepath.Join(fifo, "real"), filepath.Join(fifo, "swapped")); err != nil {
			t.Fatal(err)
		}
		if file, err := openFolder(filepath.Join(fifo, "swapped")); err == nil {
			file.Close()
			t.Fatal("a link was opened as a folder")
		}
	})
}

func TestDispatchStartFolderTrustShared(t *testing.T) {
	_, project := ownHome(t)
	shared := func(t *testing.T, folder, want string) {
		t.Helper()
		result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder))
		if result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustAccepted || deref(result.FolderTrustWhy) != "shared" ||
			deref(result.FolderTrustFolder) != folder || !strings.Contains(result.Message, want) {
			t.Errorf("%s: keys %q, result %+v", folder, keys, result)
		}
	}
	chmod := func(t *testing.T, path string, mode os.FileMode) {
		t.Helper()
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
	}
	ids := func(t *testing.T, uid, gid int) {
		t.Helper()
		was := agentIDs
		agentIDs = func() (int, int) { return uid, gid }
		t.Cleanup(func() { agentIDs = was })
	}

	t.Run("[TC-PDAGENT-336] a folder another user can change waits, and so does one with such a folder below it", func(t *testing.T) {
		for _, mode := range []os.FileMode{0o777, 0o757, os.ModeSticky | 0o777} {
			folder := project(t)
			chmod(t, folder, mode)
			shared(t, folder, "the folder can be written by every user")
		}
		folder := project(t)
		place(t, folder, "a/b/")
		chmod(t, filepath.Join(folder, "a", "b"), 0o777)
		shared(t, folder, "a folder below it can be written by every user")

		// Another owner, and a group other than the user's own, as the agent sees them.
		owned := project(t)
		ids(t, os.Getuid()+1, os.Getgid())
		shared(t, owned, "the folder belongs to another user")
		group := project(t)
		place(t, group, "src/")
		chmod(t, filepath.Join(group, "src"), 0o775)
		ids(t, os.Getuid(), os.Getgid()+1)
		shared(t, group, "a folder below it can be written by a group other than the user's own")

		// A folder every user may write in that belongs to another: /dev/shm, where one was answered.
		if info, err := os.Stat("/dev/shm"); err == nil && info.Mode()&0o002 != 0 && os.Getuid() != 0 {
			ids(t, os.Getuid(), os.Getgid())
			shared(t, "/dev/shm", "the folder belongs to another user")
		}
	})

	t.Run("[TC-PDAGENT-336] a folder only the user and their own group can write in is answered, as a clone with a umask of 002 makes", func(t *testing.T) {
		folder := project(t)
		place(t, folder, "src/a/", "README.md")
		for _, dir := range []string{folder, filepath.Join(folder, "src"), filepath.Join(folder, "src", "a")} {
			chmod(t, dir, 0o775)
		}
		if result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder)); result.Code != "ok" || len(keys) != 2 || result.FolderTrustWhy != nil {
			t.Fatalf("a folder of the user's own group: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-336] a folder whose owner cannot be read waits as one the look could not finish", func(t *testing.T) {
		was := statFolder
		statFolder = func(*os.File) (os.FileInfo, error) { return nil, syscall.EIO }
		t.Cleanup(func() { statFolder = was })
		folder := project(t)
		result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder))
		if result.Code != "START_WAITING" || len(keys) != 0 || deref(result.FolderTrustWhy) != "unlooked" {
			t.Fatalf("an unreadable owner: keys %q, result %+v", keys, result)
		}
	})
}
