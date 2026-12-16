//go:build unix

package cli

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

// autoHooks is whether this platform's agent adds hooks by itself. The hook command is
// for a POSIX shell.
const autoHooks = true

// lockLedger takes the account's lock, waiting at most about wait.
func lockLedger(path string, wait time.Duration) (func(), error) {
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, err
	}
	for deadline := time.Now().Add(wait); ; {
		err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() { _ = file.Close() }, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EINTR) {
			break
		}
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = file.Close()
	return nil, errLedgerBusy
}

// inodeOf is the folder's inode, 0 when it is not there. Not the device: a home several
// machines share has another one on each.
func inodeOf(path string) uint64 {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return uint64(stat.Ino)
	}
	return 0
}

// mayWrite is whether this process may make files in dir. A folder whose owner took their
// own write bit away counts as one it may not, for root too.
func mayWrite(dir string) bool {
	const writeAndSearch = 0o3
	info, err := os.Stat(dir)
	return err == nil && info.Mode().Perm()&0o200 != 0 && syscall.Access(dir, writeAndSearch) == nil
}

// onlyOursToChange is whether nobody but this account and root can change what path names:
// the path itself and every folder above it. A sticky folder (/tmp) lets others add names
// and not replace ours.
func onlyOursToChange(path string) bool {
	at, err := filepath.EvalSymlinks(path)
	if err != nil {
		return false
	}
	for first := true; ; first = false {
		info, err := os.Stat(at)
		if err != nil {
			return false
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Uid != 0 && int(stat.Uid) != os.Geteuid() {
			return false
		}
		sticky := !first && info.Mode()&fs.ModeSticky != 0
		if mode := info.Mode().Perm(); !sticky && (mode&0o002 != 0 || mode&0o020 != 0 && !trustedGroup(int(stat.Gid))) {
			return false
		}
		if filepath.Dir(at) == at {
			return true
		}
		at = filepath.Dir(at)
	}
}

// trustedGroup is a group that can change nothing it could not change anyway: root's,
// macOS's administrators, and the account's own private group (Debian and others give
// each user one, with a umask that makes every folder group-writable).
func trustedGroup(gid int) bool {
	if gid == 0 || runtime.GOOS == "darwin" && gid == 80 {
		return true
	}
	account, err := user.Current()
	if err != nil || account.Gid != strconv.Itoa(gid) {
		return false
	}
	group, err := user.LookupGroupId(account.Gid)
	return err == nil && group.Name == account.Username
}

func homeOf(account *user.User) string {
	if account == nil {
		return ""
	}
	return account.HomeDir
}

// runAs runs this binary as another account, with nothing of this one's environment: run
// with sudo, `uninstall` must not walk a person's folders as root.
func runAs(deps Deps, account, home string, argv []string) int {
	found, err := user.Lookup(account)
	if err != nil {
		fmt.Fprintf(deps.Stderr, "Cannot find the account %s: %v\n", account, err)
		return exitFailed
	}
	uid, errUID := strconv.ParseUint(found.Uid, 10, 32)
	gid, errGID := strconv.ParseUint(found.Gid, 10, 32)
	if errUID != nil || errGID != nil {
		return exitFailed
	}
	child := exec.Command(deps.Executable, argv...)
	child.Dir, child.Stdout, child.Stderr = "/", deps.Stdout, deps.Stderr
	child.Env = []string{"HOME=" + home, "USER=" + account, "LOGNAME=" + account, "PATH=/usr/local/bin:/usr/bin:/bin"}
	child.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}}
	if err := child.Run(); err != nil {
		fmt.Fprintf(deps.Stderr, "%v\n", err)
		return exitFailed
	}
	return exitOK
}
