//go:build linux || darwin

package jobs

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// heldArgument, in place of a job's folder, makes this binary a command that waits to begin
// (becomeCommand). A folder is an absolute path, so it is never one.
const heldArgument = "command"

// heldCommand is what the waiting process becomes, with the process itself and its start as
// they are.
type heldCommand struct {
	Path string
	Args []string
	Env  []string
}

// holdCommand starts the job's process, in a session of its own and with its output going to
// the log, but not yet its command: begin does that and returns why it could not.
//
// ⚠ SO THAT THE COMMAND NEVER RUNS UNKNOWN. Its process is written down before the command
// begins, and whoever finds the supervisor gone can end it. When the supervisor ends before
// begin, the pipe closes and the command never runs at all.
func holdCommand(root *os.Root, spec Spec) (cmd *exec.Cmd, begin func() error, err error) {
	// Looked at here: a start that fails in a missing folder says "no such file" of the
	// command.
	if info, err := os.Stat(spec.Cwd); err != nil || !info.IsDir() {
		return nil, nil, errors.New("The working folder is not there: " + spec.Cwd)
	}
	command := exec.Command(spec.Command, spec.Args...)
	if command.Err != nil {
		return nil, nil, command.Err
	}
	command.Dir, command.Env = spec.Cwd, spec.Env

	self := "/proc/self/exe" // also when an update has replaced the file it was started from
	if runtime.GOOS != "linux" {
		if self, err = os.Executable(); err != nil {
			return nil, nil, err
		}
	}
	orders, order, err := os.Pipe()
	if err != nil {
		return nil, nil, err
	}
	defer orders.Close()
	failure, failed, err := os.Pipe()
	if err != nil {
		_ = order.Close()
		return nil, nil, err
	}
	defer failed.Close()
	// Nothing of the job in its arguments, and no environment that could change what it does.
	cmd = &exec.Cmd{Path: self, Args: []string{os.Args[0], Argument, heldArgument}, Dir: spec.Cwd, Env: []string{}}
	cmd.ExtraFiles = []*os.File{orders, failed}
	if spec.Stdin != nil {
		cmd.Stdin = strings.NewReader(*spec.Stdin)
	}
	cmd.Stdout, cmd.Stderr = &logWriter{root: root, stream: Stdout}, &logWriter{root: root, stream: Stderr}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	// A program the command left behind can hold its output open for good. As exec's.
	cmd.WaitDelay = time.Second
	if err := cmd.Start(); err != nil {
		_, _ = order.Close(), failure.Close()
		return nil, nil, err
	}
	return cmd, func() error {
		defer failure.Close()
		err := json.NewEncoder(order).Encode(heldCommand{command.Path, command.Args, command.Environ()})
		_ = order.Close()
		// The command's start closes the other end and says nothing.
		said, _ := io.ReadAll(failure)
		var number int
		if _, bad := fmt.Sscan(string(said), &number); bad == nil {
			return &os.PathError{Op: "exec", Path: command.Path, Err: syscall.Errno(number)}
		}
		return err
	}, nil
}

// becomeCommand waits for the order and becomes the command it names. It returns only when
// there is none or the command cannot start.
func becomeCommand() int {
	orders, failed := os.NewFile(3, "orders"), os.NewFile(4, "failed")
	syscall.CloseOnExec(3)
	syscall.CloseOnExec(4)
	var held heldCommand
	if json.NewDecoder(orders).Decode(&held) != nil {
		return 1 // the supervisor is gone, or gave it up
	}
	err := syscall.Exec(held.Path, held.Args, held.Env)
	var number syscall.Errno
	_ = errors.As(err, &number)
	_, _ = fmt.Fprint(failed, int(number))
	return 1
}
