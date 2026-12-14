//go:build !windows

package fs

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The temporary folder here is a private directory the test makes, never the real /tmp.
func tempFixture(t *testing.T) (*Temp, string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return NewTemp([]string{root}, uint32(os.Geteuid()), fileOwner), root
}

func writeTemp(t *testing.T, path, text string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestTempReadsTheUsersOwnFile(t *testing.T) {
	temp, root := tempFixture(t)
	file := writeTemp(t, filepath.Join(root, "s", "notes.md"), "one\ntwo\n")

	t.Run("[TC-PDAGENT-173] an own file resolves and reads, lines and bytes", func(t *testing.T) {
		got, ok := temp.Resolve(file)
		if !ok || got != file {
			t.Fatalf("Resolve(%q) = %q, %v; want the same path and true", file, got, ok)
		}
		read := temp.Read(file)
		if read.Error != nil || strings.Join(read.Lines, "|") != "one|two" {
			t.Errorf("Read = %+v, want lines one|two", read)
		}
		chunk := temp.Chunk(file, 0, 0)
		if chunk.Error != nil || chunk.Size != 8 || !chunk.EOF || chunk.Data == "" {
			t.Errorf("Chunk = %+v, want 8 bytes, EOF, data", chunk)
		}
	})
	t.Run("[TC-PDAGENT-173] an unclean spelling of the same path answers the same", func(t *testing.T) {
		if got, ok := temp.Resolve(root + "/s/../s//notes.md"); !ok || got != file {
			t.Errorf("Resolve(unclean) = %q, %v; want %q", got, ok, file)
		}
	})
}

func TestTempRefusals(t *testing.T) {
	temp, root := tempFixture(t)
	outside, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	secret := writeTemp(t, filepath.Join(outside, "secret.md"), "secret")
	real := writeTemp(t, filepath.Join(root, "real", "a.md"), "a")

	refused := func(t *testing.T, path string) {
		t.Helper()
		if got, ok := temp.Resolve(path); ok {
			t.Errorf("Resolve(%q) = %q, true; want refused", path, got)
		}
		if read := temp.Read(path); read.Error == nil || len(read.Lines) != 0 {
			t.Errorf("Read(%q) = %+v, want an error and no lines", path, read)
		}
		if chunk := temp.Chunk(path, 0, 0); chunk.Error == nil || chunk.Data != "" {
			t.Errorf("Chunk(%q) = %+v, want an error and no data", path, chunk)
		}
	}

	t.Run("[TC-PDAGENT-174] a symlink as the file is refused, even to a file of the user's own", func(t *testing.T) {
		link := filepath.Join(root, "link.md")
		if err := os.Symlink(real, link); err != nil {
			t.Fatal(err)
		}
		refused(t, link)
		// A RELATIVE link inside the tree is the case os.Root follows on its own: only the walk refuses it.
		relative := filepath.Join(root, "relative.md")
		if err := os.Symlink("real/a.md", relative); err != nil {
			t.Fatal(err)
		}
		refused(t, relative)
		escape := filepath.Join(root, "escape.md")
		if err := os.Symlink(secret, escape); err != nil {
			t.Fatal(err)
		}
		refused(t, escape)
	})
	t.Run("[TC-PDAGENT-174] a symlink as a directory on the way is refused", func(t *testing.T) {
		link := filepath.Join(root, "dirlink")
		if err := os.Symlink(filepath.Join(root, "real"), link); err != nil {
			t.Fatal(err)
		}
		refused(t, filepath.Join(link, "a.md"))
		relative := filepath.Join(root, "reldir")
		if err := os.Symlink("real", relative); err != nil {
			t.Fatal(err)
		}
		refused(t, filepath.Join(relative, "a.md"))
	})
	t.Run("[TC-PDAGENT-174] a file the user does not own is refused though it is readable", func(t *testing.T) {
		stranger := NewTemp([]string{root}, uint32(os.Geteuid())+1, fileOwner)
		if _, ok := stranger.Resolve(real); ok {
			t.Error("Resolve opened a file owned by another user")
		}
		if read := stranger.Read(real); read.Error == nil {
			t.Errorf("Read answered for a file owned by another user: %+v", read)
		}
		unknown := NewTemp([]string{root}, uint32(os.Geteuid()), func(os.FileInfo) (uint32, bool) { return 0, false })
		if _, ok := unknown.Resolve(real); ok {
			t.Error("Resolve opened a file whose owner could not be read")
		}
	})
	t.Run("[TC-PDAGENT-174] a FIFO is refused and never opened", func(t *testing.T) {
		fifo := filepath.Join(root, "pipe")
		if err := syscall.Mkfifo(fifo, 0o644); err != nil {
			t.Skipf("no FIFO here: %v", err)
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			refused(t, fifo)
		}()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("a FIFO blocked the resolver: it was opened")
		}
	})
	t.Run("[TC-PDAGENT-174] a .. escape, the root itself, a relative and a directory path are refused", func(t *testing.T) {
		refused(t, filepath.Join(root, "..", filepath.Base(outside), "secret.md"))
		refused(t, root+"/real/../../"+filepath.Base(outside)+"/secret.md")
		refused(t, root)
		refused(t, root+"/")
		refused(t, filepath.Join(root, "real"))
		refused(t, "real/a.md")
		refused(t, "~/real/a.md")
		refused(t, "")
	})
	t.Run("[TC-PDAGENT-174] a path in the other tree is not the root's", func(t *testing.T) {
		refused(t, secret)
	})
}

func TestTempLimits(t *testing.T) {
	temp, root := tempFixture(t)
	t.Run("[TC-PDAGENT-175] the size, line and binary caps are the home's", func(t *testing.T) {
		big := writeTemp(t, filepath.Join(root, "big.txt"), strings.Repeat("x", DefaultMaxBytes+1000))
		read := temp.Read(big)
		if read.Error != nil || !read.Truncated || read.Bytes != DefaultMaxBytes+1000 {
			t.Errorf("Read(big) = truncated %v, bytes %d, error %v; want truncated at the cap", read.Truncated, read.Bytes, read.Error)
		}
		long := writeTemp(t, filepath.Join(root, "long.txt"), strings.Repeat("y", DefaultLineCap+50))
		if line := temp.Read(long).Lines[0]; len(line) != DefaultLineCap {
			t.Errorf("a line is %d bytes, want the cap %d", len(line), DefaultLineCap)
		}
		bin := writeTemp(t, filepath.Join(root, "bin.dat"), "a\x00b")
		if got := temp.Read(bin); !got.Binary || len(got.Lines) != 0 {
			t.Errorf("Read(binary) = %+v, want binary and no lines", got)
		}
		// Many short lines: only the byte cap can truncate this one.
		many := writeTemp(t, filepath.Join(root, "many.txt"), strings.Repeat(strings.Repeat("z", 99)+"\n", 3000))
		if got := temp.Read(many); !got.Truncated || len(got.Lines) >= 3000 {
			t.Errorf("Read(many) = truncated %v with %d lines, want cut at the byte cap", got.Truncated, len(got.Lines))
		}
		chunk := temp.Chunk(big, 0, 0)
		if chunk.Error != nil || chunk.Size != DefaultMaxBytes+1000 {
			t.Errorf("Chunk(big) = %+v", chunk)
		}
		past := temp.Chunk(big, int64(DefaultMaxBytes+5000), 0)
		if past.Error != nil || !past.EOF || past.Data != "" {
			t.Errorf("Chunk past the end = %+v, want EOF and no data", past)
		}
		if neg := temp.Chunk(big, -1, 0); neg.Error == nil {
			t.Error("a negative offset was accepted")
		}
	})
	t.Run("[TC-PDAGENT-175] a path longer than the cap is refused", func(t *testing.T) {
		if _, ok := temp.Resolve(root + "/" + strings.Repeat("d/", defaultMaxPathLen)); ok {
			t.Error("a path past the length cap resolved")
		}
	})
}

func TestTempRoots(t *testing.T) {
	t.Run("[TC-PDAGENT-176] a root named by a symlink and by its real path is one root with one answer", func(t *testing.T) {
		real, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		alias := filepath.Join(t.TempDir(), "alias")
		if err := os.Symlink(real, alias); err != nil {
			t.Fatal(err)
		}
		file := writeTemp(t, filepath.Join(real, "a.md"), "a")
		temp := NewTemp([]string{alias, real}, uint32(os.Geteuid()), fileOwner)
		if temp == nil || len(temp.roots) != 1 {
			t.Fatalf("roots = %+v, want one", temp)
		}
		for _, spelling := range []string{file, filepath.Join(alias, "a.md")} {
			if _, ok := temp.Resolve(spelling); !ok {
				t.Errorf("Resolve(%q) refused; both spellings of the root must answer alike", spelling)
			}
		}
		// The symlink is the ROOT's, which is fixed once; a link inside the tree is still refused.
		if _, ok := temp.Resolve(filepath.Join(alias, "missing.md")); ok {
			t.Error("a missing file resolved")
		}
	})
	t.Run("[TC-PDAGENT-176] roots that are nested are both usable and a path answers the same under either", func(t *testing.T) {
		outer, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		inner := filepath.Join(outer, "inner")
		file := writeTemp(t, filepath.Join(inner, "f.md"), "f")
		both := NewTemp([]string{outer, inner}, uint32(os.Geteuid()), fileOwner)
		onlyOuter := NewTemp([]string{outer}, uint32(os.Geteuid()), fileOwner)
		a, okA := both.Resolve(file)
		b, okB := onlyOuter.Resolve(file)
		if !okA || !okB || a != b {
			t.Errorf("both = %q %v, outer = %q %v; want the same", a, okA, b, okB)
		}
	})
	t.Run("[TC-PDAGENT-176] the filesystem root and a missing folder are not roots", func(t *testing.T) {
		if NewTemp([]string{"/", "/definitely/not/here", "relative"}, uint32(os.Geteuid()), fileOwner) != nil {
			t.Error("an unusable root was accepted")
		}
		var none *Temp
		if _, ok := none.Resolve("/tmp/a"); ok {
			t.Error("a nil Temp resolved a path")
		}
		if read := none.Read("/tmp/a"); read.Error == nil {
			t.Error("a nil Temp read a file")
		}
	})
}

func TestTempRootSwapped(t *testing.T) {
	t.Run("[TC-PDAGENT-191] a folder recreated under the root's name is not the root", func(t *testing.T) {
		parent, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		root := filepath.Join(parent, "tmp")
		file := writeTemp(t, filepath.Join(root, "a.md"), "a")
		temp := NewTemp([]string{root}, uint32(os.Geteuid()), fileOwner)
		if _, ok := temp.Resolve(file); !ok {
			t.Fatal("the file did not resolve before the swap")
		}
		// Moved aside, not deleted: a deleted folder's inode can be reused by the new one, which would
		// make the two the same file to the filesystem.
		if err := os.Rename(root, root+"-old"); err != nil {
			t.Fatal(err)
		}
		writeTemp(t, file, "b")
		if _, ok := temp.Resolve(file); ok {
			t.Error("a file under a recreated folder resolved")
		}
		if read := temp.Read(file); read.Error == nil {
			t.Errorf("a file under a recreated folder was read: %+v", read)
		}
	})
}
