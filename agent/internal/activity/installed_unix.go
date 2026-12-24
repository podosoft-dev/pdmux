//go:build !windows

package activity

import (
	"bufio"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// tryLockFile takes file's exclusive lock without waiting; false with no error when
// somebody holds it. The lock lasts while any process has this opening of the file.
func tryLockFile(file *os.File) (bool, error) {
	err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	if errors.Is(err, unix.EWOULDBLOCK) {
		return false, nil
	}
	return err == nil, err
}

// inheritedLock hands held's lock to a child, so that a child still running after the
// agent was killed keeps it.
func inheritedLock(held *os.File) []*os.File {
	if held == nil {
		return nil
	}
	return []*os.File{held}
}

// LoginShell is the shell a person on this host logs in with: $SHELL when it
// is an absolute path, else this user's entry in /etc/passwd, else /bin/sh.
func LoginShell(env []string) string {
	if shell := sys.EnvValue(env, "SHELL"); strings.HasPrefix(shell, "/") {
		return shell
	}
	if shell := passwdShell("/etc/passwd", os.Getuid()); shell != "" {
		return shell
	}
	return "/bin/sh"
}

// passwdShell is the login shell field of uid's line in a passwd file.
func passwdShell(file string, uid int) string {
	handle, err := os.Open(file)
	if err != nil {
		return ""
	}
	defer handle.Close()
	want := strconv.Itoa(uid)
	scanner := bufio.NewScanner(handle)
	for scanner.Scan() {
		fields := strings.Split(scanner.Text(), ":")
		if len(fields) >= 7 && fields[2] == want && strings.HasPrefix(fields[6], "/") {
			return fields[6]
		}
	}
	return ""
}

// shellArgs starts shell as a terminal would — login and interactive — and
// has it print PATH after the marker. csh takes `-l` only as its sole flag, and
// reads its rc file in every shell, so it is started without it.
func shellArgs(shell string) []string {
	script := "echo " + pathMarker + "; printenv PATH"
	switch filepath.Base(shell) {
	case "csh", "tcsh":
		return []string{"-i", "-c", script}
	}
	return []string{"-l", "-i", "-c", script}
}

// LoginShellPath is PATH as the login shell sets it up.
//
// The shell runs in a session of its own with nothing on stdin, so an rc file
// that waits for a key or attaches to a terminal gets none, and it is bounded
// by ShellTimeout. When the time is up, or when it ends, whatever it left
// running in its process group — a job an rc file put in the background — is
// killed: the shell was started to print one variable, not to keep anything.
func LoginShellPath(ctx context.Context, shell string, env []string) (string, bool) {
	runCtx, cancel := context.WithTimeout(ctx, ShellTimeout)
	defer cancel()
	cmd := exec.CommandContext(runCtx, shell, shellArgs(shell)...)
	cmd.Env = env
	if home := sys.EnvValue(env, "HOME"); home != "" {
		cmd.Dir = home
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.Cancel = func() error { return killGroup(cmd) }
	cmd.WaitDelay = time.Second
	output := &limitedBuffer{limit: 64 * 1024}
	cmd.Stdout = output
	if err := cmd.Start(); err != nil {
		return "", false
	}
	_ = cmd.Wait()
	_ = killGroup(cmd)
	// Read whatever arrived, whatever the exit: an rc file may leave the shell
	// failing after PATH was printed, and PATH is all this wanted.
	return parseLoginPath(output.String())
}

func killGroup(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}

// limitedBuffer keeps the first limit bytes and drops the rest without
// failing the writer.
type limitedBuffer struct {
	limit int
	data  []byte
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := b.limit - len(b.data); room > 0 {
		b.data = append(b.data, p[:min(room, len(p))]...)
	}
	return len(p), nil
}

func (b *limitedBuffer) String() string { return string(b.data) }
