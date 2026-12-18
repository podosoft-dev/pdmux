package cli

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// InstallIO is the applier's side of the planner/applier split. Every field is a
// function so a spec can record what an install WOULD do without owning /etc.
type InstallIO struct {
	// Mkdir creates path (and parents) with mode. enforce means "chmod it even if
	// it already existed" — see InstallAction.EnforceMode.
	Mkdir func(path string, mode fs.FileMode, enforce bool) error
	// WriteFile writes content to path with mode, replacing what is there, and gives
	// the file to owner when one is named.
	WriteFile func(path, content string, mode fs.FileMode, owner FileOwner) error
	// CopyFile copies source to dest with mode, and gives the copy to owner when one
	// is named.
	CopyFile func(source, dest string, mode fs.FileMode, owner FileOwner) error
	// Chown sets the owner (and group, when non-empty) of a DIRECTORY by NAME. Names
	// rather than ids because that is what the plan printed and what the unit file
	// says. A file is never chowned by name: see FileOwner.
	Chown func(path, owner, group string) error
}

// FileOwner is the account (and group, when non-empty) a written file goes to, by NAME;
// the zero value leaves it the writer's.
//
// ⚠ IT IS SET ON THE OPEN FILE, BEFORE THE RENAME, NEVER BY PATH. A system install runs as
// root and writes into folders it has just given to the service's account (the config
// folder, the binary folder). That account can put a link at any name in them at any
// moment, and a chmod or chown by path follows it: root would hand whatever it points at
// to the service's account. A rename replaces a link instead of following it.
type FileOwner struct {
	User, Group string
}

// DefaultInstallIO applies a plan to the real filesystem.
func DefaultInstallIO() InstallIO {
	return InstallIO{
		Mkdir:     mkdirAll,
		WriteFile: writeFile,
		CopyFile:  copyFile,
		Chown:     chown,
	}
}

// ApplyPlan performs the plan in order.
//
// It stops at the first failure and says which step failed. A partially applied
// install is not "success with a warning": the next thing the operator does is
// paste the enable commands, and they must not enable a unit whose config file
// never landed.
func ApplyPlan(plan InstallPlan, io InstallIO) error {
	for _, action := range plan.Actions {
		var err error
		switch action.Kind {
		case ActionMkdir:
			err = io.Mkdir(action.Path, action.Mode, action.EnforceMode)
		case ActionWrite:
			err = io.WriteFile(action.Path, action.Content, action.Mode, FileOwner{action.Owner, action.Group})
		case ActionCopy:
			err = io.CopyFile(action.Source, action.Path, action.Mode, FileOwner{action.Owner, action.Group})
		default:
			err = fmt.Errorf("unknown install action %q", action.Kind)
		}
		if err != nil {
			return fmt.Errorf("%s %s: %w", action.Kind, action.Path, err)
		}
		// Files were given their owner before they were renamed into place.
		if action.Kind != ActionMkdir || action.Owner == "" || io.Chown == nil {
			continue
		}
		if err := io.Chown(action.Path, action.Owner, action.Group); err != nil {
			return fmt.Errorf("chown %s to %s: %w", action.Path, action.Owner, err)
		}
	}
	return nil
}

func mkdirAll(path string, mode fs.FileMode, enforce bool) error {
	// Remember which ancestors do not exist yet. MkdirAll creates them too, with
	// the mode masked by the umask -- and the installer runs under `umask 077`, on
	// purpose, so a credential can never be written world-readable. The parent of
	// the exec directory then lands at 0700 root while the plan said 0755, and a
	// unit running as a non-root user cannot traverse it: the service dies with
	// 203/EXEC "Permission denied" and the binary inside looks perfectly fine.
	//
	// Measured on a fresh install: /opt/pdmux 0700 root, /opt/pdmux/bin 0755, and
	// an agent that had already passed its own connectivity check as root.
	missing := createdAncestors(path)
	if err := os.MkdirAll(path, mode); err != nil {
		return err
	}
	if !enforce {
		return nil
	}
	// MkdirAll's mode is masked by the umask and ignored entirely for a directory
	// that already exists, so an inherited 0755 would survive a plan that says
	// 0700. Chmod is the only way to state the mode we printed -- for every
	// directory this call brought into existence, not just the last one.
	for _, dir := range missing {
		if err := os.Chmod(dir, mode); err != nil {
			return err
		}
	}
	return os.Chmod(path, mode)
}

// createdAncestors lists the ancestors of path that do not exist yet, outermost
// first, so they can be given the mode the plan asked for after MkdirAll.
func createdAncestors(path string) []string {
	var missing []string
	for dir := filepath.Dir(path); ; dir = filepath.Dir(dir) {
		if dir == "" || dir == "." || dir == string(filepath.Separator) {
			break
		}
		if _, err := os.Stat(dir); err == nil {
			break
		}
		missing = append([]string{dir}, missing...)
		if parent := filepath.Dir(dir); parent == dir {
			break
		}
	}
	return missing
}

// writeFile writes a new file beside path and renames it into place, so a write that
// fails leaves the file that was there: an agent.json cut short has lost the host's token
// and its settings.
//
// Without an owner a link at path is followed, and its target is replaced. With one, the
// folder belongs to that account and a link there is not followed: the new file replaces
// the link (readInstalled has already refused one that was there before the install).
func writeFile(path, content string, mode fs.FileMode, owner FileOwner) error {
	target := path
	if owner.User == "" {
		resolved, err := sys.ResolveLink(path)
		if err != nil {
			return err
		}
		target = resolved
	}
	// ⚠ A masked unit is a link to /dev/null, and a rename would replace that device.
	if info, err := os.Lstat(target); err == nil && !replaceable(info, owner) {
		return fmt.Errorf("%s is not a regular file", target)
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	temporary, err := writeOwned(target, strings.NewReader(content), mode, owner)
	if err != nil {
		return err
	}
	defer os.Remove(temporary)
	return os.Rename(temporary, target)
}

// replaceable is whether a rename may put a new file where info is: a regular file, or a
// link when the write does not follow links (it has an owner).
func replaceable(info fs.FileInfo, owner FileOwner) bool {
	if info.Mode().IsRegular() {
		return true
	}
	return owner.User != "" && info.Mode()&fs.ModeSymlink != 0
}

// writeOwned writes everything from in to a file of its own beside path, with mode and
// owner, and returns its name for the caller to rename into place.
//
// The name is new: os.CreateTemp opens it with O_CREATE|O_EXCL, which refuses any name
// that is there, a link included, so nothing planted beside path is written through.
// (O_NOFOLLOW would add nothing to that, and a build tag.) Mode and owner are set on the
// open file, and the umask cannot narrow a mode set that way.
func writeOwned(path string, in io.Reader, mode fs.FileMode, owner FileOwner) (string, error) {
	temporary, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return "", err
	}
	_, err = io.Copy(temporary, in)
	if err == nil {
		err = temporary.Chmod(mode)
	}
	if err == nil && owner.User != "" {
		var uid, gid int
		if uid, gid, err = lookupIDs(owner.User, owner.Group); err == nil {
			err = temporary.Chown(uid, gid)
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

// readInstalled reads the config file an install is about to change; nil when there is
// none. A system install runs as root over a folder that belongs to the service's
// account, so a link there is not followed, nor opened: what it points to would be read
// as root and handed to that account (readNoFollow).
func readInstalled(path string, system bool) ([]byte, error) {
	_, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	read := readForEdit
	if system {
		read = readNoFollow
	}
	data, _, err := read(path)
	if errors.Is(err, errIsLink) {
		return nil, fmt.Errorf("%s is a link, and a system install does not follow one", path)
	}
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return data, nil
}

// copyFile writes through a temporary file and renames.
//
// Not because of crash-atomicity (though that too): writing directly to a binary
// that is currently EXECUTING fails with ETXTBSY on Linux, and re-running install
// while the agent is up is an ordinary thing to do. Rename swaps the directory
// entry instead, which the running process does not notice. It also replaces a link
// at dest rather than writing through it.
func copyFile(source, dest string, mode fs.FileMode, owner FileOwner) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()

	temporary, err := writeOwned(dest, in, mode, owner)
	if err != nil {
		return err
	}
	if err := os.Rename(temporary, dest); err != nil {
		os.Remove(temporary)
		return err
	}
	return nil
}

func chown(path, owner, group string) error {
	uid, gid, err := lookupIDs(owner, group)
	if err != nil {
		return err
	}
	return os.Chown(path, uid, gid)
}

func lookupIDs(owner, group string) (int, int, error) {
	account, err := user.Lookup(owner)
	if err != nil {
		return 0, 0, err
	}
	uid, err := strconv.Atoi(account.Uid)
	if err != nil {
		return 0, 0, fmt.Errorf("user %s has a non-numeric uid %q", owner, account.Uid)
	}
	gid, err := strconv.Atoi(account.Gid)
	if err != nil {
		return 0, 0, fmt.Errorf("user %s has a non-numeric gid %q", owner, account.Gid)
	}
	if group == "" {
		return uid, gid, nil
	}
	resolved, err := user.LookupGroup(group)
	if err != nil {
		return 0, 0, err
	}
	gid, err = strconv.Atoi(resolved.Gid)
	if err != nil {
		return 0, 0, fmt.Errorf("group %s has a non-numeric gid %q", group, resolved.Gid)
	}
	return uid, gid, nil
}

// ExecutablePath is the absolute path of the running binary — what the unit will
// name in ExecStart unless placeExec relocates it.
//
// EvalSymlinks matters here: a distribution that installs the binary behind a
// symlink (or /usr/local/bin/pdmux-agent -> /opt/pdmux/…) would otherwise put the
// LINK in the unit, and a self-update that replaces the link's target leaves the
// unit pointing at whatever the link now says — including nothing.
func ExecutablePath() (string, error) {
	path, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		path = resolved
	}
	return filepath.Abs(path)
}
