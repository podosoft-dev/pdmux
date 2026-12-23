package fs

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
)

// Protection names what the agent keeps to itself.
type Protection struct {
	// ConfigPath is the config file this run read. Relative paths are made absolute
	// when the protection is set.
	ConfigPath string
	// ConfigDirs are the folders that hold config files: the one this run's file is
	// in, the per-user one and the system one. Every regular file directly inside
	// them is protected (at most folderEntryLimit are read; past that every regular file is refused), which covers other
	// instances' config files and hard links to them.
	ConfigDirs []string
	// StateDirs are the agent's state folders. Everything inside is protected.
	StateDirs []string
}

// errProtected is what a read of the agent's own files answers. It says nothing about why.
var errProtected = errors.New("not available")

// folderEntryLimit bounds how many entries of a config folder are looked at. A folder
// with more entries than this cannot be checked entry by entry, so every regular file is
// refused while it stays that big (fail closed). A variable only so a test can lower it.
var folderEntryLimit = 4096

// placeOf is where an open file really is. A variable so a spec can stand in for a system
// that cannot tell.
var placeOf = handlePlace

var (
	protectMu sync.RWMutex
	protected Protection
	// delivered are the credential files the server gave this host (ProtectDelivered).
	delivered []string
)

// ProtectDelivered sets which files, by absolute path, hold a credential the server gave this
// host. They are refused like the agent's own: a person who may look at files need not be one
// who may use the credential. A path whose file is not there yet counts from when it is.
// Calling it again replaces them, and Protect leaves them.
func ProtectDelivered(paths []string) {
	next := absolutes(paths)
	protectMu.Lock()
	delivered = next
	protectMu.Unlock()
}

func deliveredPaths() []string {
	protectMu.RLock()
	defer protectMu.RUnlock()
	return delivered
}

// isDelivered compares files and not names: a link to one is the same file.
func isDelivered(info os.FileInfo) bool {
	for _, path := range deliveredPaths() {
		if one, err := os.Stat(path); err == nil && os.SameFile(info, one) {
			return true
		}
	}
	return false
}

// Protect sets what the file viewer, the transfers, the link check and the git
// content readers refuse to hand out.
//
// ⚠ WHY THIS IS NOT "THE PERSON ALREADY HAS A TERMINAL": these readers can be
// reached by a credential that has no terminal, and the agent's token is what
// proves who a host is. A file the agent needs to be itself is not for them.
//
// ⚠ THE DECISION IS MADE ON THE OPENED HANDLE (Refused), never on a name before
// the open: a name can be swapped between a check and the open. Two questions are
// asked of the handle:
//  1. identity: is it the same file as one the config folders hold directly?
//  2. containment: does the place the handle is really at lie inside a config or
//     a state folder? Judged by walking its parents with same-file comparison, so
//     symbolic links and volumes that ignore case cannot fool it.
//
// A hard link to a state-folder file made OUTSIDE the folder by someone with a
// shell on this host is not defended: that person can read the file anyway.
//
// Calling it again replaces everything.
func Protect(next Protection) {
	next.ConfigPath = absolute(next.ConfigPath)
	next.ConfigDirs = absolutes(next.ConfigDirs)
	next.StateDirs = absolutes(next.StateDirs)
	if next.ConfigPath != "" {
		next.ConfigDirs = append(next.ConfigDirs, filepath.Dir(next.ConfigPath))
	}
	protectMu.Lock()
	protected = next
	protectMu.Unlock()
}

func absolute(path string) string {
	if path == "" {
		return ""
	}
	if abs, err := filepath.Abs(path); err == nil {
		return abs
	}
	return ""
}

func absolutes(paths []string) []string {
	out := make([]string, 0, len(paths))
	for _, one := range paths {
		if abs := absolute(one); abs != "" {
			out = append(out, abs)
		}
	}
	return out
}

func current() Protection {
	protectMu.RLock()
	defer protectMu.RUnlock()
	return protected
}

// Dirs lists the absolute folders that are protected as a whole, for readers that
// must keep them out of what they run (git's pathspecs). A folder too broad to fence
// (the home, the temporary folder, the filesystem root, or one that holds them) is
// left out: protecting it would make the viewer useless.
func Dirs() []string {
	state := current()
	out := []string{}
	for _, dir := range append(append([]string{}, state.ConfigDirs...), state.StateDirs...) {
		if !tooBroad(dir) {
			out = append(out, dir)
		}
	}
	return out
}

// Paths is OwnPaths and the credential files.
func Paths() []string { return append(OwnPaths(), deliveredPaths()...) }

// OwnPaths is Dirs plus the config file itself (which stays protected even where its
// folder is too broad to fence).
func OwnPaths() []string {
	out := Dirs()
	if file := current().ConfigPath; file != "" {
		out = append(out, file)
	}
	return out
}

// tooBroad says whether a folder is one that holds the home or the temporary
// folder (or is one of them). A config file placed straight in /tmp must not
// make /tmp unreadable: that file stays protected by identity alone.
func tooBroad(dir string) bool {
	info, err := os.Stat(dir)
	if err != nil {
		return false
	}
	candidates := []string{string(filepath.Separator), os.TempDir()}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, home)
	}
	for _, candidate := range candidates {
		if candidate == "" {
			continue
		}
		if holds(candidate, info) {
			return true
		}
	}
	return false
}

// holds says whether `dir` is `place` or an ancestor of it, by same-file walk.
func holds(place string, dir os.FileInfo) bool {
	for current := filepath.Clean(place); ; current = filepath.Dir(current) {
		if st, err := os.Stat(current); err == nil && os.SameFile(st, dir) {
			return true
		}
		if filepath.Dir(current) == current {
			return false
		}
	}
}

// Refused says whether an opened file is one the agent keeps to itself.
func Refused(handle *os.File) bool {
	if len(deliveredPaths()) > 0 {
		if info, err := handle.Stat(); err != nil || isDelivered(info) {
			return true
		}
	}
	state := current()
	if state.ConfigPath == "" && len(state.ConfigDirs) == 0 && len(state.StateDirs) == 0 {
		return false
	}
	info, err := handle.Stat()
	if err != nil {
		// Cannot tell what this is: say no to it rather than hand it out.
		return true
	}
	// 1. identity: the config file itself and the regular files directly inside a config folder.
	if state.ConfigPath != "" {
		if st, err := os.Stat(state.ConfigPath); err == nil && os.SameFile(info, st) {
			return true
		}
	}
	if info.Mode().IsRegular() {
		for _, dir := range state.ConfigDirs {
			if !tooBroad(dir) && sameAsFolderFile(info, dir) {
				return true
			}
		}
	}
	// 2. containment: where the handle really is.
	place := placeOf(handle)
	if place == "" {
		return false
	}
	folders := []os.FileInfo{}
	for _, dir := range Dirs() {
		if st, err := os.Stat(dir); err == nil && st.IsDir() {
			folders = append(folders, st)
		}
	}
	if len(folders) == 0 {
		return false
	}
	for walk := filepath.Clean(place); ; walk = filepath.Dir(walk) {
		if st, err := os.Stat(walk); err == nil {
			for _, folder := range folders {
				if os.SameFile(st, folder) {
					return true
				}
			}
		}
		if filepath.Dir(walk) == walk {
			return false
		}
	}
}

func sameAsFolderFile(info os.FileInfo, dir string) bool {
	handle, err := os.Open(dir)
	if err != nil {
		return false
	}
	defer handle.Close()
	entries, err := handle.ReadDir(folderEntryLimit + 1)
	if len(entries) > folderEntryLimit {
		return true
	}
	if err != nil && len(entries) == 0 {
		return false
	}
	for _, entry := range entries {
		st, err := os.Stat(filepath.Join(dir, entry.Name()))
		if err == nil && st.Mode().IsRegular() && os.SameFile(info, st) {
			return true
		}
	}
	return false
}

// refusedPath is the cheap look at a NAME before an open. It only ever refuses
// more, and it is never the decision: Refused on the handle is. It is kept
// because it stops the open of a protected socket or device from happening at all.
func refusedPath(abs string) bool {
	for _, dir := range Dirs() {
		real, err := filepath.EvalSymlinks(abs)
		if err != nil {
			real = abs
		}
		realDir, err := filepath.EvalSymlinks(dir)
		if err != nil {
			realDir = dir
		}
		if within(filepath.Clean(real), filepath.Clean(realDir)) {
			return true
		}
	}
	return false
}

func within(path, base string) bool {
	if path == base {
		return true
	}
	if len(path) > len(base) && path[:len(base)] == base && path[len(base)] == filepath.Separator {
		return true
	}
	return false
}
