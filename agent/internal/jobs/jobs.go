// Package jobs runs commands that outlive the agent.
//
// Each job has a small process of its own beside it, the supervisor: this same binary
// with the hidden argument "job", in a session of its own. It starts the command, writes
// what the command prints, keeps its time limit and notes how it ended. The agent starts
// a supervisor and from then on only reads the job's folder, so an agent that starts
// again finds its jobs as it left them.
//
// ⚠ EVERYTHING KNOWN ABOUT A JOB IS ON THE DISK, AND NOTHING IS CACHED HERE. A Store made
// a moment ago knows as much as the one that started the job. That is the whole of how a
// job survives the agent's restart.
//
// What the agent does with it:
//
//	store := jobs.Open(folder, executable) // the executable's path, taken once at the start
//	store.EndLost()                        // from the start to the first welcome: what dead supervisors left
//	store.Own(hostID)                      // at each welcome; before the first there are no jobs
//	store.Start(ctx, spec)                 // a Refusal, or nil: look at the job
//	store.Look(id)                         // its state now; notes a lost one as lost
//	store.Tail(id, jobs.Stdout, from, max) // what it printed since, while it runs
//	store.Output(id)                       // the ends of both streams, once it has ended
//	store.Stop(ctx, id)                    // true when the job is no longer running
//	store.IDs()                            // after a connect: what runs, and ends not told yet
//	store.MarkReported(id)                 // after an end was sent
//	store.Sweep(time.Now())                // now and then
//
// Every call may be made from any goroutine.
package jobs

import (
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const (
	// MaxRunning is how many jobs may run at once on this host.
	MaxRunning = 8
	// MaxKept is how many ended jobs of one host are kept, the newest: so many the server was
	// told of, and beside them so many it was not.
	MaxKept = 64
	// KeepFor is how long an ended job is kept after the server was told.
	KeepFor = 24 * time.Hour
)

// Refusal codes of Start. CodeStopUnconfirmed is for a Stop that answered false.
const (
	CodeLimit           = "JOB_LIMIT"
	CodeNotFound        = "COMMAND_NOT_FOUND"
	CodeStartFailed     = "JOB_START_FAILED"
	CodeUnsupported     = "JOBS_UNSUPPORTED"
	CodeStopUnconfirmed = "JOB_STOP_UNCONFIRMED"
)

// The streams of a job.
const (
	Stdout = "stdout"
	Stderr = "stderr"
)

// Variables only so that the specs need not wait for them.
var (
	// startWait is how long a supervisor may take to say that the command runs.
	startWait = 15 * time.Second
	// stopGrace is how long a job asked to end may take before it is ended by force.
	stopGrace = 10 * time.Second
	// stopWait is how long Stop waits for the job to be gone: past stopGrace.
	stopWait = 15 * time.Second
	// lostGrace is stopGrace for a command whose supervisor is gone. Shorter, because the
	// look that finds it waits for it.
	lostGrace = 2 * time.Second
	// togetherWait is how long a supervisor whose command just ended waits for a signal of
	// its own. ⚠ A SERVICE MANAGER ENDS EVERY PROCESS OF A UNIT AT ONCE: without the wait a
	// command ended that way is noted as one that ended by itself.
	togetherWait = 250 * time.Millisecond
)

// Spec is one job to start. ⚠ ARGUMENTS, INPUT AND ENVIRONMENT GO TO THE SUPERVISOR
// THROUGH A PIPE, and nothing of them is written to a file or put in its arguments.
//
// An agent whose binary was just replaced starts the new one as supervisor, and the next
// agent reads what an old one wrote: to this, record and ending fields are only added.
type Spec struct {
	// ID is the server's, a UUID. The same one starts one job.
	ID      string
	Command string // resolved, as exec's
	Args    []string
	Cwd     string // "" is the agent's own
	Env     []string
	Stdin   *string // nil gives the command no input
	Timeout time.Duration
	// Stream is kept for the agent, which asks for it again after a restart (Status).
	Stream bool
	// Hide are texts the log is not to have (internal/mask). ⚠ LIKE Env THEY GO TO THE
	// SUPERVISOR THROUGH ITS PIPE and are in no file and no argument.
	Hide []string
}

// Refusal is why a job was not started.
type Refusal struct{ Code, Message string }

// Status is one job as the disk and the process table tell it.
type Status struct {
	ID string // as it was asked for
	// State is never a guess: JobLost when how it ended cannot be known, JobUnknown when
	// there is no such job here.
	State     protocol.JobState
	ExitCode  *int   // nil unless State is exited or stopped; -1 when a signal ended it
	StartedAt *int64 // epoch seconds
	EndedAt   *int64 // epoch seconds; nil for a lost job
	TimedOut  bool
	Stream    bool
	Message   string
}

// Ended says the job is over and will not change again.
func (s Status) Ended() bool {
	return s.State == protocol.JobExited || s.State == protocol.JobStopped || s.State == protocol.JobLost
}

// process is one process for good: a pid alone can be another process's by the time it
// is read back.
type process struct {
	PID   int    `json:"pid"`
	Start string `json:"start"`
}

// is says that this very process runs: sure enough to send it a signal.
func (p process) is() bool {
	start, err := activity.Started(p.PID)
	return err == nil && start != "" && start == p.Start
}

// gone says that it does not: sure enough to call its job over. ⚠ NEITHER IS THE OTHER'S
// OPPOSITE. An agent without a free descriptor can say neither.
func (p process) gone() bool {
	start, err := activity.Started(p.PID)
	return err == nil && (start == "" || start != p.Start)
}

// startOf is a process of this moment, as it can be written down.
func startOf(pid int) process {
	start, _ := activity.Started(pid)
	return process{PID: pid, Start: start}
}

// IsSupervisor is whether these are the arguments of a job's supervisor, its name first.
func IsSupervisor(argv []string) bool {
	if len(argv) < 3 || argv[1] != Argument || !filepath.IsAbs(argv[2]) {
		return false
	}
	_, ok := folderName(filepath.Base(argv[2]))
	return ok
}

var idShape = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

// folderName is the name of a job's folder. ok is false for anything but a UUID: the id
// comes from outside and becomes a path.
func folderName(id string) (string, bool) {
	name := strings.ToLower(id)
	return name, idShape.MatchString(name)
}
