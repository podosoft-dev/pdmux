//go:build linux || darwin

package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// Supported says that this platform can end a job's whole process tree. Where it cannot,
// the agent must not offer jobs.
const Supported = true

// Argument is the hidden argument that makes this binary a supervisor; the job's folder
// follows it.
const Argument = "job"

// detach gives the supervisor a session of its own: a signal to the agent's process
// group, or a closed terminal, is none to it. ⚠ A SERVICE MANAGER THAT ENDS EVERY PROCESS
// OF THE UNIT STILL ENDS IT: systemd looks at the cgroup, not at the session.
func detach(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true} }

// Supervise runs one job to its end. It reads a Spec from in, answers with one line on
// out, closes both, and from then on tells only the job's folder. It returns the
// process's exit code, which nobody reads. With heldArgument for a folder it is the job's
// command, before that begins.
func Supervise(folder string, in io.Reader, out io.Writer) int {
	if folder == heldArgument {
		return becomeCommand()
	}
	// Before anything else, so that no signal finds the process without a say in it.
	told := make(chan os.Signal, 4)
	signal.Notify(told, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	ended := make(chan os.Signal, 1)
	signal.Notify(ended, syscall.SIGCHLD)
	// An agent killed before it read the answer must not take the job with it: a Go program
	// ends when it writes to a closed standard output. Asked for, not ignored: the command
	// would inherit the ignoring.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)

	reply := func(got answer) {
		_ = json.NewEncoder(out).Encode(got)
		closeIt(out)
	}
	refuse := func(code, message string) int {
		reply(answer{Code: code, Message: message})
		return 1
	}
	var spec Spec
	err := json.NewDecoder(in).Decode(&spec)
	closeIt(in)
	if err != nil {
		return refuse(CodeStartFailed, "The job did not reach its supervisor whole")
	}
	// Through this handle and no path: a folder that was removed is not made again, and
	// one made in its place is not written to.
	root, err := os.OpenRoot(folder)
	if err != nil {
		return refuse(CodeStartFailed, "The job's folder is gone")
	}
	defer root.Close()

	// ⚠ THIS IS WHERE ONE JOB IS ONE JOB. Two agents, or one that was killed and the next,
	// can each have started a supervisor for the same id. One of them makes this file.
	claim, err := root.OpenFile(claimFile, os.O_CREATE|os.O_EXCL|os.O_WRONLY, fileMode)
	if errors.Is(err, fs.ErrExist) {
		reply(answer{Taken: true})
		return 0
	}
	if err != nil {
		return refuse(CodeStartFailed, "The job's folder cannot be written: "+err.Error())
	}
	_ = claim.Close()

	becomeReaper()
	self := startOf(os.Getpid())
	if self.Start == "" {
		return refuse(CodeStartFailed, "This host does not say when a process started, and the job could not be found again")
	}
	abandon := func(err error) int {
		forget(root, folder)
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, fs.ErrNotExist) {
			return refuse(CodeNotFound, "The command is not installed on this host")
		}
		return refuse(CodeStartFailed, err.Error())
	}
	cmd, begin, err := holdCommand(root, spec)
	if err != nil {
		return abandon(err)
	}
	child := startOf(cmd.Process.Pid)
	// ⚠ BEFORE THE COMMAND BEGINS, AND WITH ITS PROCESS. Killed at any moment, the supervisor
	// leaves a command that never ran, or a record by which it can be found and ended.
	if err := writeWhole(root, recordFile, record{
		JobID: spec.ID, Command: filepath.Base(spec.Command), StartedAt: time.Now().Unix(),
		TimeoutMs: spec.Timeout.Milliseconds(), Stream: spec.Stream, BootID: sys.BootID(), Supervisor: self, Child: &child,
	}); err != nil {
		forget(root, folder)
		return refuse(CodeStartFailed, "The job's folder cannot be written: "+err.Error())
	}
	// A stop that found no record yet left its word (Store.Stop), and answered that there is
	// no such job.
	if has(root, stopFile) {
		return abandon(errors.New("The job was stopped before it began"))
	}
	if err := begin(); err != nil {
		return abandon(err)
	}
	limit := time.NewTimer(spec.Timeout)
	reply(answer{Started: true})

	over := make(chan struct{})
	go func() {
		_ = cmd.Wait() // how it ended is in ProcessState; the error also speaks of a pipe left open
		close(over)
	}()
	job := &tree{self: self.PID, command: child.PID, known: map[int]string{child.PID: child.Start}}
	end := watch(root, job, over, told, ended, limit.C)
	if end.State != protocol.JobLost {
		code, now := cmd.ProcessState.ExitCode(), time.Now().Unix()
		end.ExitCode, end.EndedAt = &code, &now
	}
	end.StdoutBytes, end.StderrBytes = printed(cmd.Stdout), printed(cmd.Stderr)
	end.NotedAt = time.Now().Unix()
	for try := 0; try < endTries; try++ {
		// A disk that is full now may not be in a moment. Until it is written the job counts as
		// running; given up, as lost. Without the folder there is nobody to tell.
		if err := writeWhole(root, endFile, end); err == nil || errors.Is(err, fs.ErrNotExist) {
			break
		}
		time.Sleep(endPause)
	}
	return 0
}

// How often and how long apart the end is tried to be written; variables for the specs.
var (
	endTries = 60
	endPause = time.Second
)

// tidyWait is how long ended orphans wait to be asked about.
const tidyWait = 100 * time.Millisecond

// watch waits for the first reason the job ends for, and ends what has to be ended.
func watch(root *os.Root, job *tree, over <-chan struct{}, told, ended <-chan os.Signal, limit <-chan time.Time) ending {
	asked := func() protocol.JobState {
		if has(root, stopFile) {
			return protocol.JobStopped
		}
		// Somebody else ended it, the host that shuts down for one.
		return protocol.JobLost
	}
	end := ending{State: protocol.JobExited}
	var tidy <-chan time.Time
	for waiting := true; waiting; {
		select {
		case <-ended:
			// Together, not one by one: each takes a look at every process of the host.
			if tidy == nil {
				tidy = time.After(tidyWait)
			}
			continue
		case <-tidy:
			tidy = nil
			now, _ := job.look()
			now.reap()
			continue
		case <-limit:
			end.TimedOut, end.Message = true, "The job reached its time limit and was ended"
		case <-told:
			end.State = asked()
		case <-over:
			select {
			case <-told:
				end.State = asked()
			case <-time.After(togetherWait):
				// It ended by itself. What it left running was left on purpose, as after an exec.
				return end
			}
		}
		waiting = false
	}
	if end.State == protocol.JobLost {
		end.Message = "Something other than the agent ended the job"
	}
	job.end(context.Background(), stopGrace)
	<-over
	return end
}

// forget removes the folder of a job whose command did not start.
func forget(root *os.Root, folder string) {
	for _, name := range []string{recordFile, stopFile, claimFile} {
		_ = root.Remove(name)
	}
	_ = os.Remove(folder)
}

func closeIt(stream any) {
	if closer, ok := stream.(io.Closer); ok {
		_ = closer.Close()
	}
}
