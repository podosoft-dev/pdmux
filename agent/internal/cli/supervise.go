package cli

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/state"
	"github.com/podosoft-dev/pdmux/agent/internal/update"
)

// `pdmux-agent supervise` is what stands in for systemd and launchd on Windows: it starts
// `run`, and starts it again whenever it ends.
//
// WHY A PROCESS OF ITS OWN. A scheduled task does not start an action again that ended,
// and an agent that has just installed a new binary ends. A Windows service would restart it,
// but it needs the account's password or runs as SYSTEM, whose shells are not the
// person's.
//
// WHY IT RUNS FROM A COPY. It keeps running while the agent's binary is replaced, so it
// must not be that file. Only an install replaces the copy; it does next to nothing, so
// that an old one goes on serving new agents.
const superviseArgument = "supervise"

const (
	// superviseFirstWait is the pause before the agent is started again. It doubles while
	// the agent keeps ending at once, up to superviseLongestWait, and is back to the first
	// one after a run of superviseSettled.
	superviseFirstWait   = 2 * time.Second
	superviseLongestWait = time.Minute
	superviseSettled     = time.Minute

	// supervisorBinary, supervisorPIDFile and superviseLogFile are in the state directory.
	supervisorBinary  = "pdmux-supervisor.exe"
	supervisorPIDFile = "supervisor.pid"
	superviseLogFile  = "agent.log"
	// superviseLogMax is when the log is set aside as agent.log.1, over the one before.
	superviseLogMax = 5 << 20
)

// superviseLoop runs start until ctx ends. start returns when the agent has ended. replaced
// reports whether the program is another one than when it was last asked: an update or a
// rollback ended that run, and the times the program before it failed say nothing about it.
func superviseLoop(ctx context.Context, start func(context.Context) error, replaced func() bool, now func() time.Time, sleep func(context.Context, time.Duration), say func(string)) {
	wait := superviseFirstWait
	for {
		began := now()
		err := start(ctx)
		if ctx.Err() != nil {
			return
		}
		if replaced() || now().Sub(began) >= superviseSettled {
			wait = superviseFirstWait
		}
		how := "ended"
		if err != nil {
			how = "ended: " + err.Error()
		}
		say(fmt.Sprintf("the agent %s; starting it again in %s", how, wait))
		sleep(ctx, wait)
		if ctx.Err() != nil {
			return
		}
		wait = min(wait*2, superviseLongestWait)
	}
}

// restoreMissing puts a program back that an interrupted install or update left under
// another name only. An install sets the running one aside as .old; .bak is the one before the
// last update.
func restoreMissing(path string) {
	if exists(path) {
		return
	}
	for _, suffix := range []string{".old", ".bak"} {
		if os.Link(path+suffix, path) == nil || os.Rename(path+suffix, path) == nil {
			return
		}
	}
}

// programWatch returns a function that reports whether path is another file than at the
// call before.
func programWatch(path string) func() bool {
	before, _ := os.Stat(path)
	if before != nil {
		// Windows reads which file it is at the first comparison, by its name.
		os.SameFile(before, before)
	}
	return func() bool {
		after, err := os.Stat(path)
		if err != nil {
			return false
		}
		os.SameFile(after, after)
		same := before != nil && os.SameFile(before, after)
		before = after
		return !same
	}
}

func sleepOrDone(ctx context.Context, wait time.Duration) {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}

type superviseArgs struct{ config, exec, state string }

func parseSuperviseArgs(argv []string) (superviseArgs, bool) {
	var parsed superviseArgs
	if len(argv)%2 != 0 {
		return parsed, false
	}
	for i := 0; i < len(argv); i += 2 {
		switch argv[i] {
		case "--config":
			parsed.config = argv[i+1]
		case "--exec":
			parsed.exec = argv[i+1]
		case "--state":
			parsed.state = argv[i+1]
		default:
			return parsed, false
		}
	}
	return parsed, filepath.IsAbs(parsed.config) && filepath.IsAbs(parsed.exec) && filepath.IsAbs(parsed.state)
}

// superviseEnv is the environ of the agent under supervision: where it keeps its state, and
// that something starts it again, which is what lets it take a remote update.
func superviseEnv(environ []string, stateDir string) []string {
	return append(environ, state.EnvStateDir+"="+stateDir, update.EnvRestart+"="+update.RestartService)
}

func commandSupervise(ctx context.Context, argv []string, deps Deps) int {
	parsed, ok := parseSuperviseArgs(argv)
	if !ok {
		fmt.Fprintln(deps.Stderr, "supervise is started by the scheduled task that `pdmux-agent install` registers on Windows.")
		return exitRefused
	}
	if err := os.MkdirAll(parsed.state, state.DirMode); err != nil {
		fmt.Fprintf(deps.Stderr, "Cannot use %s: %v\n", parsed.state, err)
		return exitFailed
	}
	release, err := lockSupervisor(filepath.Join(parsed.state, supervisorPIDFile))
	if err != nil {
		fmt.Fprintf(deps.Stderr, "Another supervisor serves this agent: %v\n", err)
		return exitRefused
	}
	defer release()

	output := &rotatingLog{path: filepath.Join(parsed.state, superviseLogFile), max: superviseLogMax}
	defer output.Close()
	start, err := agentStarter(parsed, output)
	if err != nil {
		fmt.Fprintf(output, "supervisor: %v\n", err)
		return exitFailed
	}
	superviseLoop(ctx, func(ctx context.Context) error {
		restoreMissing(parsed.exec)
		return start(ctx)
	}, programWatch(parsed.exec), time.Now, sleepOrDone, func(line string) {
		fmt.Fprintf(output, "%s supervisor: %s\n", time.Now().UTC().Format(time.RFC3339), line)
	})
	return exitOK
}

// rotatingLog is the agent's output in a file that cannot grow without end: nothing on
// Windows keeps a scheduled task's output.
type rotatingLog struct {
	path string
	max  int64

	mu   sync.Mutex
	file *os.File
	size int64
}

var _ io.WriteCloser = (*rotatingLog)(nil)

// Write never fails: a full disk must not end the agent that is writing.
func (r *rotatingLog) Write(data []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.file != nil && r.size+int64(len(data)) > r.max {
		r.file.Close()
		r.file = nil
		_ = os.Rename(r.path, r.path+".1")
	}
	if r.file == nil {
		file, err := os.OpenFile(r.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, state.FileMode)
		if err != nil {
			return len(data), nil
		}
		r.file, r.size = file, 0
		if info, err := file.Stat(); err == nil {
			r.size = info.Size()
		}
	}
	written, _ := r.file.Write(data)
	r.size += int64(written)
	return len(data), nil
}

func (r *rotatingLog) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.file == nil {
		return nil
	}
	err := r.file.Close()
	r.file = nil
	return err
}
