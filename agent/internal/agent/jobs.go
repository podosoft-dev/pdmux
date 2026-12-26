package agent

// Detached jobs: the frames around internal/jobs.
//
// ⚠ A JOB BELONGS TO THE HOST'S DISK AND NOT TO THIS PROCESS. What is kept here is only how
// much of it the server was sent. An agent that starts again reads its jobs from the disk and
// goes on, and nothing that ends this agent (an update, a stop, a crash) is told to a job.
//
// ⚠ THE FRAMES OF ONE JOB LEAVE IN ONE ORDER: running, its output, its end, and nothing after
// that. Every look at a job and the frame that says what it saw are made under one lock, so
// no pass can send what it saw before another pass sent the end.

import (
	"context"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/jobs"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// jobsDir holds the jobs, in the state folder.
const jobsDir = "jobs"

// credentialsDir names the credential files this agent wrote, in the state folder.
const credentialsDir = "credentials"

// jobLookEvery is how often a job that runs is looked at, and so how soon its end is told and
// how often its output goes out: as often as a command's. A variable only so that the specs
// need not wait for it.
var jobLookEvery = liveOutputEvery

// jobSweepEvery is how often ended jobs are looked through for old ones, beside the time one
// ends.
const jobSweepEvery = time.Hour

// jobMessageMax is the contract's cap on jobState.message.
const jobMessageMax = 512

// openJob is a job whose end the server has not been sent, and how much of it it was.
type openJob struct {
	id string // as the server named it
	// stdout and stderr are how far into each stream the server was sent, seq the next
	// frame's number. ⚠ NOT KEPT OVER A RESTART: seq 0 tells the server to begin again.
	stdout, stderr int64
	seq            int
	// at is when the last output frame went.
	at time.Time
}

// hostJobs is what the agent keeps about the jobs of this host.
type hostJobs struct {
	store *jobs.Store // nil: this host takes none
	// stop is store.Stop; a spec replaces it, as nothing it starts survives a KILL.
	stop func(ctx context.Context, id string) bool

	// telling is held over a look at a job and the frame that says it. ⚠ NEVER TAKEN ON THE
	// READ LOOP: it is held over a send, and over a look that may have to end what a lost job
	// left.
	telling sync.Mutex
	open    map[string]*openJob // by the id in lower case
	host    string              // whose jobs are in open

	// wake has watchJobs look now; greet has it tell everything, once after each welcome, and
	// look through the disk for old jobs, which it cannot before the first;
	// sweep has it look for old jobs, after one ended.
	wake         chan struct{}
	greet, sweep atomic.Bool

	mu sync.Mutex
	// starting is closed when the last jobStart that came for an id has been answered.
	starting map[string]chan struct{}
}

func newHostJobs(dir string) *hostJobs {
	j := &hostJobs{
		open:     map[string]*openJob{},
		wake:     make(chan struct{}, 1),
		starting: map[string]chan struct{}{},
	}
	// Once, here: after an update the running binary's own path names a file that is gone.
	executable, err := os.Executable()
	if jobs.Supported && dir != "" && err == nil {
		j.store = jobs.Open(dir, executable)
		j.stop = j.store.Stop
	}
	return j
}

// welcomed notes which host the server says this is, and has everything told. It runs on the
// read loop, before any job frame of that server.
func (j *hostJobs) welcomed(hostID string) {
	if j.store != nil {
		j.store.Own(hostID)
	}
	j.greet.Store(true)
	j.look()
}

func (j *hostJobs) look() {
	select {
	case j.wake <- struct{}{}:
	default:
	}
}

// startComes notes a jobStart for id, on the read loop. before is closed when the one that
// came before it has been answered, nil when there is none; done says this one has been.
func (j *hostJobs) startComes(id string) (before <-chan struct{}, done func()) {
	j.mu.Lock()
	defer j.mu.Unlock()
	key, mine := strings.ToLower(id), make(chan struct{})
	if last := j.starting[key]; last != nil {
		before = last
	}
	j.starting[key] = mine
	return before, func() {
		j.mu.Lock()
		defer j.mu.Unlock()
		if j.starting[key] == mine {
			delete(j.starting, key)
		}
		close(mine)
	}
}

// started is closed when every jobStart for id that came so far has been answered; nil when
// none waits. ⚠ A jobStop OR A jobCheck THAT OVERTOOK ITS jobStart would be answered "no such
// job", and the job would run with nobody who knows.
func (j *hostJobs) started(id string) <-chan struct{} {
	j.mu.Lock()
	defer j.mu.Unlock()
	if last := j.starting[strings.ToLower(id)]; last != nil {
		return last
	}
	return nil
}

// find opens what the disk holds of this host's jobs and the server has not been told: what
// runs, and ends.
func (j *hostJobs) find() {
	j.telling.Lock()
	defer j.telling.Unlock()
	if host := j.store.Host(); host != j.host {
		// Another host's are no longer this agent's to tell of.
		j.host, j.open = host, map[string]*openJob{}
	}
	for _, id := range j.store.IDs() {
		if key := strings.ToLower(id); j.open[key] == nil {
			j.open[key] = &openJob{id: id}
		}
	}
}

func (j *hostJobs) opened() []*openJob {
	j.telling.Lock()
	defer j.telling.Unlock()
	found := make([]*openJob, 0, len(j.open))
	for _, job := range j.open {
		found = append(found, job)
	}
	return found
}

// onJobFrame hands a job frame on. It runs on the read loop: only what has to happen in the
// order the frames came is done here.
func (a *Agent) onJobFrame(frame protocol.DownstreamFrame) {
	switch f := frame.(type) {
	case *protocol.JobStartFrame:
		job := f.Job
		before, done := a.jobs.startComes(job.JobID)
		a.spawnPass("jobStart", func(ctx context.Context) {
			defer done()
			if over(ctx, before) {
				a.handleJobStart(ctx, job)
			}
		})
	case *protocol.JobStopFrame:
		id, started := f.JobID, a.jobs.started(f.JobID)
		a.spawnPass("jobStop", func(ctx context.Context) {
			if over(ctx, started) {
				a.handleJobStop(ctx, id)
			}
		})
	case *protocol.JobCheckFrame:
		// Each for itself: one that is being started is answered later, the others now.
		for _, id := range f.JobIDs {
			started := a.jobs.started(id)
			a.spawnPass("jobCheck", func(ctx context.Context) {
				if over(ctx, started) {
					a.tellJob(id, nil)
				}
			})
		}
	}
}

// over waits for done, nil being nothing to wait for. false: the agent is ending, and what
// was asked is neither done nor answered. The server asks the next agent.
func over(ctx context.Context, done <-chan struct{}) bool {
	if done != nil {
		select {
		case <-done:
		case <-ctx.Done():
		}
	}
	return ctx.Err() == nil
}

// handleJobStart starts a job and says where it is. Everything about the command is as
// handleExec has it: no shell, the login PATH, an environment without the agent's own.
func (a *Agent) handleJobStart(ctx context.Context, job protocol.AgentJobStart) {
	refusal := &jobs.Refusal{Code: jobs.CodeUnsupported, Message: "This host cannot run detached jobs"}
	if a.jobs.store != nil {
		loginPath := a.commandPath(ctx, job.Command)
		lease := a.credentials.Lease(ctx)
		defer lease.Release()
		if ctx.Err() != nil {
			return // and not started without the PATH it needs
		}
		binary := sys.ResolveBinaryIn(job.Command, loginPath, "")
		spec := jobs.Spec{
			ID:      job.JobID,
			Command: binary,
			Args:    job.Args,
			Env:     commandEnv(sys.ChildEnv(), loginPath, givenTo(binary, lease), job.Context),
			Hide:    lease.Values(),
			Stdin:   job.Stdin,
			Timeout: time.Duration(job.TimeoutMs) * time.Millisecond,
			Stream:  job.Stream != nil && *job.Stream,
		}
		if job.Cwd != nil {
			spec.Cwd = *job.Cwd
		}
		refusal = a.jobs.store.Start(ctx, spec)
		if ctx.Err() != nil {
			return // it may have started: the next agent finds it and says so
		}
	}
	// ⚠ THE COMMAND'S NAME AND NOTHING ELSE OF IT: arguments, input and environment can hold a
	// prompt or a secret.
	fields := []log.Field{log.F("jobId", job.JobID), log.F("command", job.Command)}
	if refusal != nil {
		a.logger.Warn("Did not start a job", append(fields, log.F("code", refusal.Code))...)
	} else {
		a.logger.Info("A job was asked for and is there", fields...)
	}
	a.tellJob(job.JobID, refusal)
}

// handleJobStop ends a job and answers when nothing of it is left, or says that it could not
// be seen gone.
func (a *Agent) handleJobStop(ctx context.Context, id string) {
	var unconfirmed *jobs.Refusal
	if a.jobs.store != nil && !a.jobs.stop(ctx, id) {
		if ctx.Err() != nil {
			return // the job was told to end; the next agent says how that went
		}
		unconfirmed = &jobs.Refusal{Code: jobs.CodeStopUnconfirmed, Message: "The job was told to end and could not be seen gone"}
	}
	a.tellJob(id, unconfirmed)
}

// tellJob looks at a job and sends where it is. why is for a job that is not there or still
// runs: the reason it was not started, or not ended.
func (a *Agent) tellJob(id string, why *jobs.Refusal) {
	a.jobs.telling.Lock()
	defer a.jobs.telling.Unlock()
	status := jobs.Status{ID: id, State: protocol.JobUnknown}
	if a.jobs.store != nil {
		status = a.jobs.store.Look(id)
	}
	a.sendJob(status, why)
}

// sendJob sends one state. telling is held.
func (a *Agent) sendJob(status jobs.Status, why *jobs.Refusal) {
	// ⚠ AN OPEN SOCKET IS NOT A SERVER THAT TAKES THIS AGENT. Not told now, it is told after
	// the next welcome, from the disk.
	if !a.accepted.Load() {
		return
	}
	job := protocol.NewAgentJobState()
	job.JobID, job.State, job.Message = status.ID, status.State, status.Message
	job.ExitCode, job.StartedAt, job.EndedAt, job.TimedOut = status.ExitCode, status.StartedAt, status.EndedAt, status.TimedOut
	if status.Ended() {
		job.Stdout, job.Stderr, job.Truncated = a.jobs.store.Output(status.ID)
	} else if why != nil {
		job.Code, job.Message = &why.Code, why.Message
	}
	// ⚠ A LONGER ONE FAILS THE WHOLE FRAME, and a start nobody answers: it can name a path.
	job.Message = truncate(job.Message, jobMessageMax)
	key := strings.ToLower(status.ID)
	if status.State == protocol.JobRunning && a.jobs.open[key] == nil {
		a.jobs.open[key] = &openJob{id: status.ID}
		a.jobs.look()
	}
	if !a.client.Send(&protocol.JobStateFrame{Job: job}) || status.State == protocol.JobRunning {
		return
	}
	delete(a.jobs.open, key)
	if status.Ended() {
		// ⚠ ONLY NOW. An end noted as told before it was sent is one nobody hears of.
		a.jobs.store.MarkReported(status.ID)
		a.logger.Info("Told the server how a job ended", log.F("jobId", status.ID), log.F("state", string(status.State)), log.F("timedOut", status.TimedOut))
		a.jobs.sweep.Store(true)
		a.jobs.look()
	}
}

// watchJobs follows the jobs that run: their output, their end, and what the disk may forget.
// It sleeps while none does. One loop for all of them: their frames share one socket.
func (a *Agent) watchJobs(ctx context.Context) {
	j := a.jobs
	// ⚠ BEFORE ANY WELCOME. What a dead supervisor left is ended by the look that finds it, and
	// a host whose server is away must not wait for it. Whose a job is, the welcome says.
	//
	// ⚠ AND AGAIN UNTIL THE WELCOME, WHILE ANY RUNS. A supervisor can end after the first look,
	// or be ending during it, and until this host has a name nothing else here looks at a job.
	left := j.store.EndLost()
	var swept time.Time
	for first := true; ; first = false {
		if !first && j.unnamed(left) {
			left = j.store.EndLost()
		}
		greet := j.greet.Swap(false)
		if greet {
			j.find()
		}
		opened := j.opened()
		for _, job := range opened {
			if ctx.Err() != nil {
				return
			}
			a.followJob(job, greet)
		}
		if j.sweep.Swap(false) || greet || time.Since(swept) >= jobSweepEvery {
			if removed := j.store.Sweep(time.Now()); removed > 0 {
				a.logger.Info("Removed old jobs", log.F("count", removed))
			}
			swept = time.Now()
		}
		timer := time.NewTimer(j.pause(len(opened), left))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-j.wake:
			timer.Stop()
		case <-timer.C:
		}
	}
}

// unnamed says that jobs run here, left of them at the last look, and no server has said yet
// which host this is, so that nobody follows them.
func (j *hostJobs) unnamed(left int) bool { return left > 0 && j.store.Host() == "" }

// pause is how long watchJobs sleeps when nothing wakes it: long unless a job runs.
func (j *hostJobs) pause(opened, left int) time.Duration {
	if opened > 0 || j.unnamed(left) {
		return jobLookEvery
	}
	return jobSweepEvery
}

// followJob sends what is new about one job: its end, or what it printed since. greet sends
// that it runs as well.
func (a *Agent) followJob(job *openJob, greet bool) {
	a.jobs.telling.Lock()
	defer a.jobs.telling.Unlock()
	if a.jobs.open[strings.ToLower(job.id)] != job || a.jobs.host != a.jobs.store.Host() {
		return // told meanwhile, or no longer this host's
	}
	status := a.jobs.store.Look(job.id)
	if greet || status.State != protocol.JobRunning {
		a.sendJob(status, nil)
	}
	if status.State == protocol.JobRunning && status.Stream && time.Since(job.at) >= jobLookEvery {
		a.sendJobOutput(job)
	}
}

// sendJobOutput sends what the job printed since the last frame, at most the newest
// liveOutputMax of each stream. telling is held. ⚠ NOTHING IS HELD HERE FOR A FRAME THAT WAS
// NOT SENT: the output is on the disk, and the next frame is read from the same place.
func (a *Agent) sendJobOutput(job *openJob) {
	if !a.accepted.Load() {
		return
	}
	stdout, stdoutAt := a.jobs.store.Tail(job.id, jobs.Stdout, job.stdout, liveOutputMax)
	stderr, stderrAt := a.jobs.store.Tail(job.id, jobs.Stderr, job.stderr, liveOutputMax)
	if len(stdout) == 0 && len(stderr) == 0 {
		return
	}
	output := protocol.NewExecOutput()
	output.CommandID, output.Seq = job.id, job.seq
	output.Stdout, output.StdoutCut = string(stdout), len(stdout) > 0 && stdoutAt > job.stdout
	output.Stderr, output.StderrCut = string(stderr), len(stderr) > 0 && stderrAt > job.stderr
	if !a.client.Send(&protocol.ExecOutputFrame{Output: output}) {
		return
	}
	job.seq++
	job.at = time.Now()
	if len(stdout) > 0 {
		job.stdout = stdoutAt + int64(len(stdout))
	}
	if len(stderr) > 0 {
		job.stderr = stderrAt + int64(len(stderr))
	}
}
