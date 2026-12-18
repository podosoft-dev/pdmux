package cli

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// settingsBackupSuffix names the one copy kept of a settings file this command changed.
const settingsBackupSuffix = ".pdmux-backup"

// settingsTries bounds how often a change is worked out again because another program
// wrote the file in the meantime.
const settingsTries = 5

// settingsEditor changes files that belong to a person: their CLI's settings.
//
// ⚠ IT REFUSES RATHER THAN GUESSES, AND A REFUSAL CHANGES NOTHING. A read-only file was
// made so by somebody; a link that leaves the settings folder points into something else
// that is managed (a dotfiles repository, another account's file). Both are said and left.
//
// One editor lives for one command, so a command that changes a file twice (the hooks,
// then the status line) keeps the copy from before its first change.
type settingsEditor struct {
	backedUp map[string]bool
	// beforeSwap runs when the new file is ready and not yet in place; a test writes to
	// the settings there, as another program would.
	beforeSwap func(path string)
}

// settingsFile is one file to change. root is the folder it may be in, links followed.
type settingsFile struct {
	root, path string
	// backup keeps a copy first: a file that holds a person's own settings.
	backup bool
}

// settingsChange works out the new content; nil means the file should not exist. It may
// run more than once and changes nothing itself.
type settingsChange func(before []byte, exists bool) (after []byte, err error)

// edit applies change and returns the new content and whether anything differs. With
// dryRun it makes every check and writes nothing.
func (e *settingsEditor) edit(file settingsFile, dryRun bool, change settingsChange) (after []byte, changed bool, err error) {
	for range settingsTries {
		target, err := sys.ResolveLink(file.path)
		if err != nil {
			return nil, false, err
		}
		before, info, err := readForEdit(target)
		exists := err == nil
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, false, err
		}
		if after, err = change(before, exists); err != nil {
			return nil, false, err
		}
		if exists && after != nil && bytes.Equal(before, after) || !exists && after == nil {
			return after, false, nil
		}
		if !insideFolder(file.root, target) {
			return nil, false, fmt.Errorf("a link to %s, which is outside %s, so not changing it; make the change in that file yourself", target, file.root)
		}
		if exists && info.Mode().Perm()&0o200 == 0 {
			return nil, false, fmt.Errorf("read-only (mode %04o), so not changing it; make it writable first if you want this", info.Mode().Perm())
		}
		if dryRun {
			return after, true, nil
		}
		first := exists && file.backup && !e.backedUp[file.path]
		if first {
			if err := keepBackup(file.path+settingsBackupSuffix, before); err != nil {
				return nil, false, fmt.Errorf("could not keep a copy first, so not changing it: %w", err)
			}
		}
		done, err := e.swap(file.path, target, before, after, exists, info)
		if err != nil {
			return nil, false, err
		}
		if done {
			if first {
				if e.backedUp == nil {
					e.backedUp = map[string]bool{}
				}
				e.backedUp[file.path] = true
			}
			return after, true, nil
		}
	}
	return nil, false, errors.New("another program keeps changing it, so not changing it; try again")
}

// swap puts after in place of target in one rename, or removes it. done is false when the
// file is no longer what before was read from: the caller starts over.
//
// ⚠ THE LAST LOOK IS RIGHT BEFORE THE RENAME. No CLI takes a lock on its settings, so a
// write that lands between that look and the rename is still lost; everything slow (the
// new file, its bytes on disk) is done before it.
func (e *settingsEditor) swap(path, target string, before, after []byte, exists bool, info fs.FileInfo) (done bool, err error) {
	temporary := ""
	if after != nil {
		if temporary, err = writeSibling(target, after, info); err != nil {
			return false, err
		}
		defer os.Remove(temporary)
	}
	if e.beforeSwap != nil {
		e.beforeSwap(path)
	}
	if again, err := sys.ResolveLink(path); err != nil || again != target {
		return false, err
	}
	now, _, err := readForEdit(target)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	if (err == nil) != exists || !bytes.Equal(now, before) {
		return false, nil
	}
	if after == nil {
		return true, os.Remove(target)
	}
	return true, os.Rename(temporary, target)
}

// readForEdit is readSettings with what the open file is.
func readForEdit(path string) ([]byte, fs.FileInfo, error) {
	data, err := readSettings(path)
	if err != nil {
		return nil, nil, err
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, nil, err
	}
	return data, info, nil
}

// errIsLink is readNoFollow's answer for a link.
var errIsLink = errors.New("it is a link, and it is not followed")

// betweenCheckAndOpen runs in readNoFollow after the check of path and before its
// open; nil outside tests, which change the file there as another account could.
var betweenCheckAndOpen func(path string)

// readNoFollow is readForEdit for a file in a folder another account owns, read as
// root: a link at path is refused before anything is opened through it, since what
// it points to would be read with root's rights. The open itself does not follow
// one either (oNoFollow), so a link put there after the check is refused too, and
// the file opened must be the one checked.
//
// ⚠ A HARD LINK IS NOT A LINK TO Lstat. The folder's account can link a file it
// may not read (another account's, root's) into its folder and have root read it
// here. So, as root, the file opened must have no other name and belong to the
// account that owns its folder (rootMayRead).
func readNoFollow(path string) ([]byte, fs.FileInfo, error) {
	checked, err := os.Lstat(path)
	if err != nil {
		return nil, nil, err
	}
	if checked.Mode()&fs.ModeSymlink != 0 {
		return nil, nil, errIsLink
	}
	if betweenCheckAndOpen != nil {
		betweenCheckAndOpen(path)
	}
	data, opened, err := readOpened(path, oNoFollow)
	if err != nil {
		if again, lerr := os.Lstat(path); lerr == nil && again.Mode()&fs.ModeSymlink != 0 {
			return nil, nil, errIsLink
		}
		return nil, nil, err
	}
	if !os.SameFile(checked, opened) {
		return nil, nil, errors.New("it was replaced while it was read")
	}
	if err := rootMayRead(path, opened); err != nil {
		return nil, nil, err
	}
	return data, opened, nil
}

// writeSibling writes data whole to a new file beside path: 0600, or the mode and owner
// of the file it will replace. The rename that follows is the only step a reader sees.
func writeSibling(path string, data []byte, replaces fs.FileInfo) (string, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return "", err
	}
	_, err = temporary.Write(data)
	if err == nil && replaces != nil {
		if err = keepOwner(temporary, replaces); err == nil {
			err = temporary.Chmod(replaces.Mode().Perm())
		}
	}
	if err == nil {
		err = temporary.Sync()
	}
	if closeErr := temporary.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(temporary.Name())
		return "", err
	}
	return temporary.Name(), nil
}

// keepBackup is the settings as they were, readable by their owner alone: they may hold
// a key in `env`. It replaces the copy an earlier command kept.
func keepBackup(path string, data []byte) error {
	temporary, err := writeSibling(path, data, nil)
	if err != nil {
		return err
	}
	defer os.Remove(temporary)
	return os.Rename(temporary, path)
}

// insideFolder is whether path is in folder once every link on both sides is followed.
// Parts that do not exist yet are taken as they are written.
func insideFolder(folder, path string) bool {
	relative, err := filepath.Rel(realPath(folder), filepath.Join(realPath(filepath.Dir(path)), filepath.Base(path)))
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) && !filepath.IsAbs(relative)
}

func realPath(path string) string {
	if absolute, err := filepath.Abs(path); err == nil {
		path = absolute
	}
	rest := ""
	for at := path; ; at = filepath.Dir(at) {
		if resolved, err := filepath.EvalSymlinks(at); err == nil {
			return filepath.Join(resolved, rest)
		}
		if filepath.Dir(at) == at {
			return path
		}
		rest = filepath.Join(filepath.Base(at), rest)
	}
}
