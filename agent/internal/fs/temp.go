package fs

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// Temp is read-only access to the agent user's OWN files under the system
// temporary folder, for the file viewer a terminal link opens.
//
// WHY THIS EXISTS: a coding CLI prints the paths of the files it writes for you,
// and many are scratch files under the temporary folder, outside the home. The
// person already has a terminal on this host as this same account, so the viewer
// shows nothing a `cat` in the pane would not; what it must not become is a way
// to read other accounts' files or to walk the disk.
//
// ⚠ THE RULES ARE NARROWER THAN THE HOME'S, AND EACH IS A STRUCTURE, NOT A CHECK:
//   - the roots are fixed once, with their symlinks resolved, so one file does not
//     have two spellings with two answers;
//   - a path qualifies by name first (absolute, inside a root, never the root);
//   - every component is walked one at a time and a symlink on the way, or as the
//     file itself, is refused, because the temporary folder is writable by every
//     account and a link there is how somebody else points a path at your file;
//   - nothing but a regular file is ever opened (never a FIFO: opening one blocks);
//   - the OPENED handle must be owned by this process's effective user, judged by
//     fstat on the handle and never by path, so a swap between check and open
//     cannot hand over somebody else's file.
//
// Nothing is listed, created or changed here: only `Resolve`, `Read` and `Chunk`.
type Temp struct {
	roots []tempRoot
	// owner reports who owns a file; ok false means it cannot be known, which refuses it.
	owner func(os.FileInfo) (uid uint32, ok bool)
	euid  uint32
}

type tempRoot struct {
	// spellings are the root as named and with its symlinks resolved: a path may arrive in either.
	spellings []string
	real      string
	// info is the root as it was when fixed: the folder opened later must be this one.
	info os.FileInfo
}

var errTemp = errors.New("not a file this host's user owns under the temporary folder")

// NewTemp fixes the roots. A path that is not an absolute existing directory, or
// is the filesystem root itself, is left out; none left means the feature is
// unavailable (nil). `owner` and `euid` are the injection point for the owner
// comparison (nil `owner` is the platform's).
func NewTemp(candidates []string, euid uint32, owner func(os.FileInfo) (uint32, bool)) *Temp {
	if owner == nil {
		owner = fileOwner
	}
	t := &Temp{owner: owner, euid: euid}
	seen := map[string]bool{}
	for _, candidate := range candidates {
		if candidate == "" || !filepath.IsAbs(candidate) {
			continue
		}
		clean := filepath.Clean(candidate)
		real, err := filepath.EvalSymlinks(clean)
		if err != nil {
			continue
		}
		real = filepath.Clean(real)
		info, err := os.Stat(real)
		if err != nil || !info.IsDir() || real == filepath.Dir(real) {
			continue
		}
		if seen[real] {
			continue
		}
		seen[real] = true
		spellings := []string{clean}
		if real != clean {
			spellings = append(spellings, real)
		}
		t.roots = append(t.roots, tempRoot{spellings: spellings, real: real, info: info})
	}
	if len(t.roots) == 0 {
		return nil
	}
	return t
}

// locate says which root holds `candidate` and where, by name only.
func (t *Temp) locate(candidate string) (root tempRoot, rel string, ok bool) {
	if t == nil || candidate == "" || len(candidate) > defaultMaxPathLen || strings.ContainsRune(candidate, 0) {
		return tempRoot{}, "", false
	}
	if !filepath.IsAbs(candidate) {
		return tempRoot{}, "", false
	}
	target := filepath.Clean(candidate)
	for _, one := range t.roots {
		if rel, ok := insideHome(one.spellings, target); ok {
			return one, filepath.ToSlash(rel), true
		}
	}
	return tempRoot{}, "", false
}

// Resolve answers "is this absolute path a file the viewer may open here?" and
// returns the cleaned path to ask `Read` and `Chunk` with.
func (t *Temp) Resolve(candidate string) (string, bool) {
	file, err := t.open(candidate)
	if err != nil {
		return "", false
	}
	_ = file.Close()
	return filepath.Clean(candidate), true
}

// Read returns one file's lines, with the same caps as a file under the home.
func (t *Temp) Read(candidate string) protocol.FsFile {
	file := protocol.NewFsFile()
	file.Path = candidate
	handle, err := t.open(candidate)
	if err != nil {
		return failedFile(file, err)
	}
	defer handle.Close()
	return readHandle(file, handle)
}

// Chunk returns one slice of a file, with the same caps as a file under the home.
func (t *Temp) Chunk(candidate string, offset int64, length int) protocol.FsChunk {
	chunk := protocol.NewFsChunk()
	chunk.Path = candidate
	chunk.Offset = int(offset)
	if offset < 0 {
		return failedChunk(chunk, errors.New("negative offset"))
	}
	if length <= 0 || length > DefaultChunkBytes {
		length = DefaultChunkBytes
	}
	handle, err := t.open(candidate)
	if err != nil {
		return failedChunk(chunk, err)
	}
	defer handle.Close()
	return chunkHandle(chunk, handle, offset, length)
}

// open walks to the file one component at a time and returns its handle, or
// refuses. The directories on the way are held open only while walking.
func (t *Temp) open(candidate string) (*os.File, error) {
	if refusedPath(candidate) {
		return nil, errTemp
	}
	root, rel, ok := t.locate(candidate)
	if !ok || rel == "." {
		return nil, errTemp
	}
	base, err := os.OpenRoot(root.real)
	if err != nil {
		return nil, errTemp
	}
	current := base
	defer func() { _ = current.Close() }()
	// ⚠ THE ROOT IS OPENED BY NAME, SO IT MUST BE THE FOLDER FIXED AT START. If it was deleted, another
	// user can create the name again (on macOS even as a symlink); that folder is not this one.
	if now, err := base.Stat("."); err != nil || !os.SameFile(root.info, now) {
		return nil, errTemp
	}
	parts := strings.Split(rel, "/")
	for _, part := range parts[:len(parts)-1] {
		before, err := current.Lstat(part)
		if err != nil || before.Mode()&os.ModeSymlink != 0 || !before.IsDir() {
			return nil, errTemp
		}
		next, err := current.OpenRoot(part)
		if err != nil {
			return nil, errTemp
		}
		// The directory opened is the one that was looked at: a link swapped in between is not.
		after, err := next.Stat(".")
		if err != nil || !os.SameFile(before, after) {
			_ = next.Close()
			return nil, errTemp
		}
		_ = current.Close()
		current = next
	}
	name := parts[len(parts)-1]
	// ⚠ THIS Lstat-THEN-fstat SameFile PAIR MUST STAY. It, not an open flag, is what keeps a name that is
	// swapped between a file, a link and a FIFO from yielding another file or blocking (a reviewer raced
	// such a name for about 220k reads: never the other file, never blocked).
	// Lstat first: a FIFO, device, socket, directory or link is refused without being opened.
	before, err := current.Lstat(name)
	if err != nil || !before.Mode().IsRegular() {
		return nil, errTemp
	}
	handle, err := current.OpenFile(name, os.O_RDONLY|tempOpenFlags, 0)
	if err != nil {
		return nil, errTemp
	}
	after, err := handle.Stat()
	if err != nil || !after.Mode().IsRegular() || !os.SameFile(before, after) {
		_ = handle.Close()
		return nil, errTemp
	}
	if uid, known := t.owner(after); !known || uid != t.euid {
		_ = handle.Close()
		return nil, errTemp
	}
	if Refused(handle) {
		_ = handle.Close()
		return nil, errTemp
	}
	return handle, nil
}
