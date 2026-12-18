//go:build unix

package cli

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

// asRoot says this process reads with root's rights; tests change it.
var asRoot = func() bool { return os.Geteuid() == 0 }

// systemUID owns the links on a path that root follows (rootsOwnLinks): root's;
// tests make it their own uid to stand for root's.
var systemUID uint32 = 0

var (
	errHardLinked = errors.New("it has another name (a hard link), and it is not read as root")
	errNotOwners  = errors.New("it does not belong to the account that owns its folder, and it is not read as root")
	errLinkedPath = errors.New("a folder on its path is a link another account made, and it is not read as root")
)

// rootMayRead is readNoFollow's check of the file it opened at path: nothing for a
// process that is not root; as root, no folder on the path may be a link another
// account made (rootsOwnLinks), and the file must have one name and the owner of
// its folder (ownedAlone).
//
// ⚠ THE FOLDER'S OWNER IS READ THROUGH ITS PATH, WHICH FOLLOWS LINKS. An account
// that owns a folder above the file (a state folder in its home) could replace it
// with a link to root's folder, and root's file would then match root's folder.
// The links are checked after the open, so a link put back as it was after the
// open leaves the account's folder against root's file: refused by the owners.
// The service account is not known where the record is read, so the path is
// checked instead of comparing with that account.
func rootMayRead(path string, opened fs.FileInfo) error {
	if !asRoot() {
		return nil
	}
	if err := rootsOwnLinks(filepath.Dir(path)); err != nil {
		return err
	}
	folder, err := os.Stat(filepath.Dir(path))
	if err != nil {
		return err
	}
	owner, ok := folder.Sys().(*syscall.Stat_t)
	if !ok {
		return errNotOwners
	}
	return ownedAlone(opened, int(owner.Uid))
}

// rootsOwnLinks says every link on the way to folder, the folder itself and each
// folder above it, belongs to root (systemUID): a link only root could make is part
// of the system (macOS's /var), one another account made can lead root anywhere.
func rootsOwnLinks(folder string) error {
	at, err := filepath.Abs(folder)
	if err != nil {
		return err
	}
	for {
		info, err := os.Lstat(at)
		if err != nil {
			return err
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			stat, ok := info.Sys().(*syscall.Stat_t)
			if !ok || stat.Uid != systemUID {
				return errLinkedPath
			}
		}
		parent := filepath.Dir(at)
		if parent == at {
			return nil
		}
		at = parent
	}
}

// ownedAlone says a file has no other name and belongs to owner (a uid).
func ownedAlone(info fs.FileInfo, owner int) error {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return errNotOwners
	}
	if stat.Nlink > 1 {
		return errHardLinked
	}
	if int(stat.Uid) != owner {
		return errNotOwners
	}
	return nil
}
