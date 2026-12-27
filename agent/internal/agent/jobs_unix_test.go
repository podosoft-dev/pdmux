//go:build linux || darwin

package agent

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/codexown/codexfake"
	"github.com/podosoft-dev/pdmux/agent/internal/jobs"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

// TestMain makes this binary what the agent's is: a job's supervisor with the argument
// "job". The agent under test starts its own executable, which is this one. Under the name codex
// it is a stand-in for that CLI.
func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) == "codex" && os.Getenv("PDMUX_TEST_NAMED") == "" {
		os.Exit(codexfake.Main(os.Args[1:]))
	}
	if len(os.Args) == 3 && os.Args[1] == jobs.Argument {
		os.Exit(jobs.Supervise(os.Args[2], os.Stdin, os.Stdout))
	}
	jobLookEvery = 200 * time.Millisecond
	os.Exit(m.Run())
}

// jobsMark is in the environment of everything a spec's jobs start, so that what they left
// can be found.
const jobsMark = "PDMUX_JOBS_SPEC"

// jobHost is a host with a folder for jobs. Its agents come and go; the folder stays.
type jobHost struct {
	*testing.T
	dir, work string
	mark      string
}

func newJobHost(t *testing.T) *jobHost {
	t.Helper()
	host := &jobHost{T: t, dir: filepath.Join(t.TempDir(), "jobs"), work: t.TempDir(), mark: newJobID()}
	t.Setenv(jobsMark, host.mark)
	t.Cleanup(func() {
		var left []int
		for wait := time.Now().Add(5 * time.Second); time.Now().Before(wait); time.Sleep(20 * time.Millisecond) {
			if left = host.running(); len(left) == 0 {
				return
			}
		}
		for _, pid := range left {
			t.Errorf("the spec left process %d", pid)
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	return host
}

func newJobID() string {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	return fmt.Sprintf("%x-%x-%x-%x-%x", raw[:4], raw[4:6], raw[6:8], raw[8:10], raw[10:])
}

// running are the processes jobs of this spec started that still run. Only Linux tells.
func (j *jobHost) running() (found []int) {
	entries, _ := filepath.Glob("/proc/[0-9]*/environ")
	for _, entry := range entries {
		environ, err := os.ReadFile(entry)
		if err == nil && bytes.Contains(environ, []byte(jobsMark+"="+j.mark)) {
			pid, _ := strconv.Atoi(filepath.Base(filepath.Dir(entry)))
			found = append(found, pid)
		}
	}
	return found
}

// agent starts an agent on this host.
func (j *jobHost) agent(mutate func(*Options)) *harness {
	j.Helper()
	return start(j.T, func(o *Options) {
		o.JobsDir = j.dir
		if mutate != nil {
			mutate(o)
		}
	})
}

// welcomed starts one and has it welcomed.
func (j *jobHost) welcomed(mutate func(*Options)) *harness {
	j.Helper()
	h := j.agent(mutate)
	h.welcome(nil)
	return h
}

// gone ends an agent the way a stop of its service does.
func (j *jobHost) gone(h *harness) {
	j.Helper()
	h.stop()
	select {
	case <-h.done:
	case <-time.After(waitFor):
		j.Fatal("the agent did not end")
	}
}

// folder is where the jobs of the host every spec's server calls this one are.
func (j *jobHost) folder(id string) string { return filepath.Join(j.dir, testHostID, id) }

func (j *jobHost) file(name string) string { return filepath.Join(j.work, name) }

func (j *jobHost) touch(name string) {
	j.Helper()
	if err := os.WriteFile(j.file(name), nil, 0o600); err != nil {
		j.Fatal(err)
	}
}

// pid is what a script wrote into a file of the work folder.
func (j *jobHost) pid(name string) (pid int) {
	j.Helper()
	j.eventually("a pid in "+name, func() bool {
		text, _ := os.ReadFile(j.file(name))
		pid, _ = strconv.Atoi(strings.TrimSpace(string(text)))
		return pid > 0 && strings.HasSuffix(string(text), "\n")
	})
	return pid
}

func (j *jobHost) eventually(what string, check func() bool) {
	j.Helper()
	for wait := time.Now().Add(30 * time.Second); time.Now().Before(wait); time.Sleep(10 * time.Millisecond) {
		if check() {
			return
		}
	}
	j.Fatalf("never: %s", what)
}

// shell is a job that runs a script in the work folder and whose output is followed.
func (j *jobHost) shell(script string) protocol.AgentJobStart {
	stream := true
	return protocol.AgentJobStart{
		JobID: newJobID(), Command: "sh", Args: []string{"-c", script}, Cwd: &j.work,
		TimeoutMs: 60_000, Stream: &stream,
	}
}

// told is what one connection was sent about a job, in order.
func told(h *harness, id string) (states []protocol.AgentJobState, output []protocol.ExecOutput, late bool) {
	ended := false
	for _, frame := range h.session.sent() {
		switch f := frame.(type) {
		case *protocol.JobStateFrame:
			if f.Job.JobID == id {
				late = late || ended && f.Job.State == protocol.JobRunning
				ended = ended || f.Job.State != protocol.JobRunning && f.Job.State != protocol.JobUnknown
				states = append(states, f.Job)
			}
		case *protocol.ExecOutputFrame:
			if f.Output.CommandID == id {
				late = late || ended
				output = append(output, f.Output)
			}
		}
	}
	return states, output, late
}

// is waits for a state of a job on the current connection.
func (j *jobHost) is(h *harness, id string, state protocol.JobState) (found protocol.AgentJobState) {
	j.Helper()
	j.eventually("the job is "+string(state), func() bool {
		states, _, _ := told(h, id)
		for _, one := range states {
			if one.State == state {
				found = one
				return true
			}
		}
		return false
	})
	return found
}

// printed is the text of the frames, which count from 0 and have no gap unless one says so.
func (j *jobHost) printed(frames []protocol.ExecOutput) (stdout string) {
	j.Helper()
	for i, frame := range frames {
		if frame.Seq != i {
			j.Fatalf("frame %d has the number %d", i, frame.Seq)
		}
		stdout += frame.Stdout
	}
	return stdout
}

func jobCode(job protocol.AgentJobState) string {
	if job.Code == nil {
		return ""
	}
	return *job.Code
}

// counting prints a number ten times a second until the file go is there.
const counting = `echo first; i=0; while [ ! -e go ]; do i=$((i+1)); echo "line $i"; sleep 0.1; done; echo last; echo wrong >&2; exit 7`

// [TC-PDAGENT-528] A job goes on without its agent, and the next agent tells of it.
func TestJobsOverARestart(t *testing.T) {
	t.Run("[TC-PDAGENT-528] goes on when its agent stops, and the next one tells where it is, what it prints and how it ends", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		if !framesOf[*protocol.HelloFrame](h)[0].Hello.Commands.Jobs {
			t.Fatal("hello.commands.jobs is false")
		}
		job := host.shell(counting)
		h.session.send(&protocol.JobStartFrame{Job: job})
		if got := host.is(h, job.JobID, protocol.JobRunning); got.StartedAt == nil || got.ExitCode != nil || got.EndedAt != nil || got.Stdout != "" || got.Code != nil {
			t.Fatalf("it runs as %+v", got)
		}
		host.eventually("two frames of output", func() bool { _, output, _ := told(h, job.JobID); return len(output) >= 2 })
		_, output, _ := told(h, job.JobID)
		if text := host.printed(output); !strings.HasPrefix(text, "first\nline 1\n") {
			t.Fatalf("it printed %q", text)
		}
		host.gone(h)
		if len(host.running()) == 0 && runtime.GOOS == "linux" {
			t.Fatal("the job ended with its agent")
		}

		h = host.agent(nil)
		// Not yet: the server has not said that it takes this agent.
		time.Sleep(jobLookEvery + 300*time.Millisecond)
		if states, output, _ := told(h, job.JobID); len(states)+len(output) != 0 {
			t.Fatalf("told before the welcome: %+v %+v", states, output)
		}
		h.welcome(nil)
		host.is(h, job.JobID, protocol.JobRunning)
		host.eventually("output again", func() bool { _, output, _ := told(h, job.JobID); return len(output) >= 2 })
		host.touch("go")
		end := host.is(h, job.JobID, protocol.JobExited)
		if end.ExitCode == nil || *end.ExitCode != 7 || end.EndedAt == nil || end.TimedOut || end.Truncated ||
			!strings.HasPrefix(end.Stdout, "first\nline 1\n") || !strings.HasSuffix(end.Stdout, "\nlast\n") || end.Stderr != "wrong\n" {
			t.Fatalf("it ended as %+v", end)
		}
		// Seconds in which an end told twice, or output after it, would come.
		time.Sleep(2*jobLookEvery + 300*time.Millisecond)
		states, output, late := told(h, job.JobID)
		if len(states) != 2 || late {
			t.Fatalf("%d states, something after the end: %v", len(states), late)
		}
		// From the start again, since the second agent does not know how far the first one was.
		if text := host.printed(output); !strings.HasPrefix(end.Stdout, text) || output[0].StdoutCut {
			t.Fatalf("the second agent sent %q", text)
		}

		// Told is told: not after the next welcome, but to a server that asks.
		h.reconnect()
		waitUntil(t, "the welcome to be adopted", func() bool { return h.agent.accepted.Load() })
		time.Sleep(3 * jobLookEvery)
		if states, _, _ := told(h, job.JobID); len(states) != 0 {
			t.Fatalf("told again after the next welcome: %+v", states)
		}
		h.session.send(&protocol.JobCheckFrame{JobIDs: []string{job.JobID}})
		if again := host.is(h, job.JobID, protocol.JobExited); *again.ExitCode != 7 || again.Stdout != end.Stdout {
			t.Fatalf("asked again: %+v", again)
		}
	})

	t.Run("[TC-PDAGENT-528] an end and output that found no connection go after the next welcome", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		late := host.shell(`while [ ! -e go ]; do sleep 0.05; done`)
		ends, goes := host.shell(`echo short; while [ ! -e end ]; do sleep 0.02; done; exit 3`), host.shell(counting)
		h.session.send(&protocol.JobStartFrame{Job: ends})
		h.session.send(&protocol.JobStartFrame{Job: goes})
		host.is(h, ends.JobID, protocol.JobRunning)
		host.eventually("output", func() bool { _, output, _ := told(h, goes.JobID); return len(output) > 0 })
		closed := make(chan struct{})
		h.gate.Store(&closed)
		h.session.conn.CloseNow()
		before := h.session
		host.eventually("the agent sees it is alone", func() bool { return !h.agent.accepted.Load() })
		host.touch("end")
		host.eventually("the end on the disk", func() bool {
			_, err := os.Stat(filepath.Join(host.folder(ends.JobID), "end.json"))
			return err == nil
		})
		// The server asked and went: the answer finds nobody.
		h.agent.tellJob(ends.JobID, nil)
		h.agent.handleJobStart(context.Background(), late)
		time.Sleep(2 * jobLookEvery)
		if _, err := os.Stat(filepath.Join(host.folder(ends.JobID), "reported")); err == nil {
			t.Fatal("an end nobody was sent is noted as told")
		}
		h.gate.Store(nil)
		close(closed)
		h.session = <-h.accepted
		// An open socket is no welcome yet.
		time.Sleep(3 * jobLookEvery)
		for _, frame := range h.session.sent() {
			switch frame.(type) {
			case *protocol.JobStateFrame, *protocol.ExecOutputFrame:
				t.Fatalf("told before the welcome: %+v", frame)
			}
		}
		h.welcome(nil)
		if end := host.is(h, ends.JobID, protocol.JobExited); *end.ExitCode != 3 || end.Stdout != "short\n" {
			t.Fatalf("it ended as %+v", end)
		}
		host.is(h, goes.JobID, protocol.JobRunning)
		host.is(h, late.JobID, protocol.JobRunning)
		host.eventually("output on the new connection", func() bool { _, output, _ := told(h, goes.JobID); return len(output) > 0 })
		host.touch("go")
		end := host.is(h, goes.JobID, protocol.JobExited)
		host.is(h, late.JobID, protocol.JobExited)
		// This agent knows how far it was, so it goes on from there.
		_, first, _ := told(&harness{session: before}, goes.JobID)
		_, second, _ := told(h, goes.JobID)
		if text := host.printed(append(first, second...)); !strings.HasPrefix(end.Stdout, text) {
			t.Fatalf("over two connections it was %q", text)
		}
	})

	t.Run("[TC-PDAGENT-528] a job whose supervisor was killed is lost, with no exit code", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		job := host.shell(`echo $PPID > keeper; while [ ! -e go ]; do sleep 0.05; done`)
		h.session.send(&protocol.JobStartFrame{Job: job})
		host.is(h, job.JobID, protocol.JobRunning)
		if err := syscall.Kill(host.pid("keeper"), syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
		if got := host.is(h, job.JobID, protocol.JobLost); got.ExitCode != nil || got.EndedAt != nil || got.Code != nil || got.Message == "" {
			t.Fatalf("it is %+v", got)
		}

		// With no server at all, what the killed one left is ended all the same: nobody else
		// keeps its time limit.
		alone := host.shell(`echo $PPID > keeper2; echo $$ > pid2; while :; do sleep 0.05; done`)
		h.session.send(&protocol.JobStartFrame{Job: alone})
		host.is(h, alone.JobID, protocol.JobRunning)
		keeper, pid := host.pid("keeper2"), host.pid("pid2")
		host.gone(h)
		if err := syscall.Kill(keeper, syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
		h = host.agent(nil)
		host.eventually("what the lost job left is ended", func() bool { return syscall.Kill(pid, 0) != nil })
		h.welcome(nil)
		host.is(h, alone.JobID, protocol.JobLost)
	})

	t.Run("[TC-PDAGENT-633] a supervisor that ends before any welcome, but after the agent's first look", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		lost := host.shell(`echo $PPID > keeper; echo $$ > pid; while :; do sleep 0.05; done`)
		kept := host.shell(`echo $$ > kept; while [ ! -e go ]; do sleep 0.05; done`)
		for _, job := range []protocol.AgentJobStart{lost, kept} {
			h.session.send(&protocol.JobStartFrame{Job: job})
			host.is(h, job.JobID, protocol.JobRunning)
		}
		keeper, pid, other := host.pid("keeper"), host.pid("pid"), host.pid("kept")
		host.gone(h)

		h = host.agent(nil)
		time.Sleep(5 * jobLookEvery)
		if syscall.Kill(pid, 0) != nil || syscall.Kill(other, 0) != nil {
			t.Fatal("a job was ended while its supervisor ran")
		}
		if err := syscall.Kill(keeper, syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
		host.eventually("what the lost job left is ended", func() bool { return syscall.Kill(pid, 0) != nil })
		time.Sleep(5 * jobLookEvery)
		if syscall.Kill(other, 0) != nil {
			t.Fatal("the job whose supervisor runs was ended too")
		}
		h.welcome(nil)
		host.is(h, lost.JobID, protocol.JobLost)
		host.touch("go")
		host.is(h, kept.JobID, protocol.JobExited)
	})

	t.Run("[TC-PDAGENT-634] an agent looks often only while a job runs", func(t *testing.T) {
		j := newHostJobs(filepath.Join(t.TempDir(), "jobs"))
		if left := j.store.EndLost(); left != 0 || j.unnamed(left) || j.pause(0, left) != jobSweepEvery {
			t.Fatalf("with no job, %d left and a pause of %v", left, j.pause(0, left))
		}
		if !j.unnamed(1) || j.pause(0, 1) != jobLookEvery {
			t.Fatal("a job nobody follows yet is not looked at")
		}
		j.store.Own(testHostID)
		if j.unnamed(1) || j.pause(0, 1) != jobSweepEvery || j.pause(1, 0) != jobLookEvery {
			t.Fatal("after a welcome only the followed jobs count")
		}
	})

	t.Run("[TC-PDAGENT-528] an agent that is ending answers nothing it does not know", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		waitUntil(t, "the welcome to be adopted", func() bool { return h.agent.accepted.Load() })
		ending, end := context.WithCancel(context.Background())
		maybe, stopped := host.shell(`while [ ! -e go ]; do sleep 0.05; done`), host.shell(`while [ ! -e go ]; do sleep 0.05; done`)
		h.session.send(&protocol.JobStartFrame{Job: stopped})
		host.is(h, stopped.JobID, protocol.JobRunning)
		go func() {
			defer end()
			for wait := time.Now().Add(waitFor); time.Now().Before(wait); {
				if _, err := os.Stat(host.folder(maybe.JobID)); err == nil {
					return
				}
			}
		}()
		// The end comes while the supervisor starts: the job may run or not.
		h.agent.handleJobStart(ending, maybe)
		h.agent.handleJobStop(ending, stopped.JobID)
		// Nor does it start one without the PATH the command needs.
		unready, supervisor := host.shell("exit 0"), host.file("supervisor")
		if err := os.WriteFile(supervisor, []byte("#!/bin/sh\necho > "+host.file("supervised")+"\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		idle := New(Options{URL: "ws://127.0.0.1:1", LedgerStore: &memoryStore{}, LinkStore: state.NewLinkStore(t.TempDir())})
		idle.jobs.store = jobs.Open(host.dir, supervisor)
		idle.jobs.store.Own(testHostID)
		idle.handleJobStart(ending, unready)
		time.Sleep(500 * time.Millisecond)
		if _, err := os.Stat(host.file("supervised")); err == nil {
			t.Error("it started a job without the PATH")
		}
		h.session.send(&protocol.JobCheckFrame{JobIDs: []string{unready.JobID}})
		host.is(h, unready.JobID, protocol.JobUnknown)
		for _, frame := range framesOf[*protocol.JobStateFrame](h) {
			if frame.Job.Code != nil {
				t.Errorf("it said %+v", frame.Job)
			}
		}
		// What was told to end ends, and that is told.
		host.is(h, stopped.JobID, protocol.JobStopped)
		host.touch("go")
	})

	t.Run("[TC-PDAGENT-528] a socket that takes nothing holds up no other frame of the server", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		waitUntil(t, "the welcome to be adopted", func() bool { return h.agent.HostID() == testHostID })
		// As a send that hangs does.
		h.agent.jobs.telling.Lock()
		job := host.shell("exit 0")
		h.session.send(&protocol.JobStartFrame{Job: job})
		h.session.send(&protocol.JobCheckFrame{JobIDs: []string{job.JobID}})
		h.session.send(&protocol.JobStopFrame{JobID: newJobID()})
		h.session.send(&protocol.ExecFrame{Exec: streamed("00000000-0000-4000-8000-000000000528", "echo here", false)})
		answered := func() bool { return len(framesOf[*protocol.ExecResultFrame](h)) == 1 }
		for wait := time.Now().Add(waitFor); time.Now().Before(wait) && !answered(); time.Sleep(10 * time.Millisecond) {
		}
		ok := answered()
		h.agent.jobs.telling.Unlock()
		if !ok {
			t.Fatal("the agent's loop waited for a job's frame")
		}
		host.is(h, job.JobID, protocol.JobExited)
	})
}

// [TC-PDAGENT-529] One name starts one job, and a stop ends that job and nothing else.
// [TC-PDAGENT-533] Two agents of one account, each with a server of its own.
func TestJobsOfTwoServers(t *testing.T) {
	const other = "0b0b0b0b-0000-4000-8000-000000000002"
	// welcomedAs starts an agent on this machine that a server of its own calls id.
	welcomedAs := func(host *jobHost, id string) *harness {
		h := host.agent(nil)
		h.session.send(&protocol.WelcomeFrame{HostID: id, Config: testConfig(nil), ServerVersion: "0.1.0-spec"})
		return h
	}
	about := func(h *harness, id string) (n int) {
		states, output, _ := told(h, id)
		return len(states) + len(output)
	}
	const prints = `echo $$ > shell; while [ ! -e go ]; do echo secret; sleep 0.05; done; exit 4`

	t.Run("[TC-PDAGENT-533] neither server hears of the other's job, or can end it", func(t *testing.T) {
		host := newJobHost(t)
		a, job := welcomedAs(host, testHostID), host.shell(prints)
		a.session.send(&protocol.JobStartFrame{Job: job})
		host.is(a, job.JobID, protocol.JobRunning)
		shell := host.pid("shell")
		b, its := welcomedAs(host, other), host.shell("exit 0")
		b.session.send(&protocol.JobStartFrame{Job: its})
		host.is(b, its.JobID, protocol.JobExited)
		time.Sleep(5 * jobLookEvery)
		if n := about(b, job.JobID); n != 0 {
			t.Fatalf("the other server was sent %d frames about it", n)
		}
		b.session.send(&protocol.JobStopFrame{JobID: job.JobID})
		if got := host.is(b, job.JobID, protocol.JobUnknown); got.Code != nil {
			t.Errorf("the other server's stop is answered %+v", got)
		}
		b.session.send(&protocol.JobCheckFrame{JobIDs: []string{job.JobID}})
		host.eventually("the check is answered", func() bool { return about(b, job.JobID) == 2 })
		if err := syscall.Kill(shell, 0); err != nil {
			t.Fatal("the other server's stop ended it")
		}
		host.touch("go")
		if end := host.is(a, job.JobID, protocol.JobExited); *end.ExitCode != 4 || !strings.HasPrefix(end.Stdout, "secret\n") {
			t.Fatalf("its own server hears %+v", end)
		}
		if n := about(a, its.JobID); n != 0 {
			t.Errorf("and %d frames about the other's", n)
		}
	})

	t.Run("[TC-PDAGENT-533] a server that calls this host another one hears nothing of the jobs it had", func(t *testing.T) {
		host := newJobHost(t)
		h, job := host.welcomed(nil), host.shell(prints)
		h.session.send(&protocol.JobStartFrame{Job: job})
		host.is(h, job.JobID, protocol.JobRunning)
		h.session.conn.CloseNow()
		h.session = <-h.accepted
		h.session.send(&protocol.WelcomeFrame{HostID: other, Config: testConfig(nil), ServerVersion: "0.1.0-spec"})
		time.Sleep(5 * jobLookEvery)
		if n := about(h, job.JobID); n != 0 {
			t.Errorf("it was sent %d frames", n)
		}
		host.touch("go")
		host.eventually("the job ended", func() bool {
			_, err := os.Stat(filepath.Join(host.folder(job.JobID), "end.json"))
			return err == nil
		})
	})

	t.Run("[TC-PDAGENT-533] installed again for another server it tells that one nothing, and the host itself at another address all", func(t *testing.T) {
		host := newJobHost(t)
		h, job, ended := host.welcomed(nil), host.shell(prints), host.shell("while [ ! -e end ]; do sleep 0.02; done; exit 3")
		h.session.send(&protocol.JobStartFrame{Job: job})
		h.session.send(&protocol.JobStartFrame{Job: ended})
		host.is(h, job.JobID, protocol.JobRunning)
		host.is(h, ended.JobID, protocol.JobRunning)
		host.gone(h)
		host.touch("end")
		// What a host before that one left, long ago.
		before := filepath.Join(host.dir, "0b0b0b0b-0000-4000-8000-000000000003", newJobID())
		for name, text := range map[string]string{"job.json": `{"startedAt":1}`, "end.json": `{"state":"exited","notedAt":1}`} {
			if err := os.MkdirAll(before, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(before, name), []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		next := welcomedAs(host, other)
		host.eventually("the oldest files are gone", func() bool { _, err := os.Stat(before); return os.IsNotExist(err) })
		host.eventually("the other ended", func() bool {
			_, err := os.Stat(filepath.Join(host.folder(ended.JobID), "end.json"))
			return err == nil
		})
		time.Sleep(5 * jobLookEvery)
		if n := about(next, job.JobID) + about(next, ended.JobID); n != 0 {
			t.Fatalf("the new server was sent %d frames about jobs of the old", n)
		}
		host.gone(next)
		if _, err := os.Stat(filepath.Join(host.folder(ended.JobID), "reported")); err == nil {
			t.Fatal("an end its server never heard of is noted as told")
		}
		// Every spec's server has an address of its own.
		h = host.welcomed(nil)
		host.is(h, job.JobID, protocol.JobRunning)
		if end := host.is(h, ended.JobID, protocol.JobExited); *end.ExitCode != 3 {
			t.Fatalf("it ended as %+v", end)
		}
		host.touch("go")
		host.is(h, job.JobID, protocol.JobExited)
	})
}

func TestJobsStartedAndStopped(t *testing.T) {
	t.Run("[TC-PDAGENT-529] asked for twice, starts once and answers twice", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		job := host.shell(`echo run >> runs; while [ ! -e go ]; do sleep 0.05; done`)
		h.session.send(&protocol.JobStartFrame{Job: job})
		h.session.send(&protocol.JobStartFrame{Job: job})
		host.eventually("two answers", func() bool { states, _, _ := told(h, job.JobID); return len(states) == 2 })
		// The next agent is asked too, by a server that does not know whether its start arrived.
		host.gone(h)
		h = host.welcomed(nil)
		h.session.send(&protocol.JobStartFrame{Job: job})
		host.eventually("an answer and what the welcome brings", func() bool { states, _, _ := told(h, job.JobID); return len(states) == 2 })
		for _, state := range func() []protocol.AgentJobState { s, _, _ := told(h, job.JobID); return s }() {
			if state.State != protocol.JobRunning || state.Code != nil {
				t.Fatalf("answered %+v", state)
			}
		}
		host.touch("go")
		host.is(h, job.JobID, protocol.JobExited)
		if runs, _ := os.ReadFile(host.file("runs")); string(runs) != "run\n" {
			t.Fatalf("it ran %q", runs)
		}
	})

	t.Run("[TC-PDAGENT-529] a stop or a check that comes right behind its start finds the job", func(t *testing.T) {
		host := newJobHost(t)
		ready := make(chan struct{})
		h := host.welcomed(func(o *Options) {
			o.LoginPath = func(context.Context) string { <-ready; return os.Getenv("PATH") }
		})
		job, asked := host.shell(`echo $$ > pid; sleep 300`), host.shell(`sleep 300`)
		h.session.send(&protocol.JobStartFrame{Job: job})
		h.session.send(&protocol.JobStopFrame{JobID: strings.ToUpper(job.JobID)})
		h.session.send(&protocol.JobStartFrame{Job: asked})
		h.session.send(&protocol.JobCheckFrame{JobIDs: []string{asked.JobID}})
		time.Sleep(200 * time.Millisecond)
		close(ready)
		host.is(h, strings.ToUpper(job.JobID), protocol.JobStopped)
		host.eventually("both answers", func() bool { states, _, _ := told(h, asked.JobID); return len(states) == 2 })
		for _, frame := range framesOf[*protocol.JobStateFrame](h) {
			if frame.Job.State == protocol.JobUnknown {
				t.Fatalf("answered %+v", frame.Job)
			}
		}
		h.session.send(&protocol.JobStopFrame{JobID: asked.JobID})
		host.is(h, asked.JobID, protocol.JobStopped)
	})

	t.Run("[TC-PDAGENT-529] a stop ends what the job started and no other process, and nothing follows it", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		away := `sh -c 'echo $$ > deep; exec sleep 300' &`
		if _, err := exec.LookPath("setsid"); err == nil {
			away = `setsid sh -c 'echo $$ > deep; exec sleep 300' &`
		}
		job := host.shell(away + ` echo $$ > pid; while :; do echo talking; sleep 0.02; done`)
		other := host.shell(`echo $$ > other; while [ ! -e go ]; do sleep 0.05; done`)
		h.session.send(&protocol.JobStartFrame{Job: job})
		h.session.send(&protocol.JobStartFrame{Job: other})
		pid, deep, neighbour := host.pid("pid"), host.pid("deep"), host.pid("other")
		host.eventually("output", func() bool { _, output, _ := told(h, job.JobID); return len(output) > 0 })
		// What the loop holds while the end goes out.
		h.agent.jobs.telling.Lock()
		stale := h.agent.jobs.open[job.JobID]
		h.agent.jobs.telling.Unlock()
		h.session.send(&protocol.JobStopFrame{JobID: job.JobID})
		got := host.is(h, job.JobID, protocol.JobStopped)
		for _, gone := range []int{pid, deep} {
			if syscall.Kill(gone, 0) == nil {
				t.Errorf("answered while process %d of the job runs", gone)
			}
		}
		if got.Code != nil || got.ExitCode == nil || got.EndedAt == nil {
			t.Errorf("stopped as %+v", got)
		}
		if syscall.Kill(neighbour, 0) != nil {
			t.Error("the other job's process was ended too")
		}
		time.Sleep(jobLookEvery + 300*time.Millisecond)
		before, _, late := told(h, job.JobID)
		if late {
			t.Error("something of the job came after its end")
		}
		h.agent.followJob(stale, true)
		time.Sleep(jobLookEvery)
		if after, _, _ := told(h, job.JobID); len(after) != len(before) {
			t.Errorf("an end that was told is told again: %+v", after)
		}
		// A process that a KILL does not end cannot be made here, so the answer is.
		h.agent.jobs.stop = func(context.Context, string) bool { return false }
		h.session.send(&protocol.JobStopFrame{JobID: other.JobID})
		host.eventually("an answer that says so", func() bool {
			states, _, _ := told(h, other.JobID)
			last := states[len(states)-1]
			return last.State == protocol.JobRunning && jobCode(last) == jobs.CodeStopUnconfirmed && last.Message != ""
		})
		h.agent.jobs.stop = h.agent.jobs.store.Stop
		host.touch("go")
		if end := host.is(h, other.JobID, protocol.JobExited); end.Code != nil {
			t.Errorf("a job that ended by itself is %+v", end)
		}
		// Nothing to stop is an answer too.
		nobody := newJobID()
		h.session.send(&protocol.JobStopFrame{JobID: nobody})
		if got := host.is(h, nobody, protocol.JobUnknown); got.Code != nil {
			t.Errorf("no such job is %+v", got)
		}
	})
}

// [TC-PDAGENT-530] The host runs a bounded number, says why it starts no more, and forgets
// old ones only.
func TestJobsAreBounded(t *testing.T) {
	t.Run("[TC-PDAGENT-530] a start that is refused is answered with its code", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		var running []protocol.AgentJobStart
		for range jobs.MaxRunning {
			job := host.shell(`while [ ! -e go ]; do sleep 0.1; done`)
			running = append(running, job)
			h.session.send(&protocol.JobStartFrame{Job: job})
		}
		for _, job := range running {
			host.is(h, job.JobID, protocol.JobRunning)
		}
		over := host.shell("touch started")
		h.session.send(&protocol.JobStartFrame{Job: over})
		if got := host.is(h, over.JobID, protocol.JobUnknown); jobCode(got) != jobs.CodeLimit || got.Message == "" {
			t.Fatalf("one too many is %+v", got)
		}
		host.touch("go")
		for _, job := range running {
			host.is(h, job.JobID, protocol.JobExited)
		}

		missing, nowhere := host.shell(""), host.shell("touch started")
		missing.Command = "no-such-command-of-pdmux"
		// Longer than the message may be, and cut inside a character by bytes.
		folder := host.file(strings.Repeat("🙂", 60) + "/" + strings.Repeat("🙂", 60) + strings.Repeat("/"+strings.Repeat("x", 200), 3))
		nowhere.Cwd = &folder
		h.session.send(&protocol.JobStartFrame{Job: missing})
		h.session.send(&protocol.JobStartFrame{Job: nowhere})
		if got := host.is(h, missing.JobID, protocol.JobUnknown); jobCode(got) != jobs.CodeNotFound {
			t.Errorf("a missing command is %+v", got)
		}
		if got := host.is(h, nowhere.JobID, protocol.JobUnknown); jobCode(got) != jobs.CodeStartFailed || strings.Contains(got.Message, "�") {
			t.Errorf("a missing folder is %+v", got)
		}
		if _, err := os.Stat(host.file("started")); err == nil {
			t.Error("a refused job ran")
		}
	})

	t.Run("[TC-PDAGENT-530] an old end is forgotten, an old job that runs is not", func(t *testing.T) {
		host := newJobHost(t)
		h := host.welcomed(nil)
		old, runs, newer := host.shell("exit 0"), host.shell(`while [ ! -e go ]; do sleep 0.05; done`), host.shell("exit 0")
		h.session.send(&protocol.JobStartFrame{Job: old})
		h.session.send(&protocol.JobStartFrame{Job: runs})
		host.is(h, old.JobID, protocol.JobExited)
		host.is(h, runs.JobID, protocol.JobRunning)
		// Told that long ago.
		past, told := time.Now().Add(-jobs.KeepFor-time.Minute), filepath.Join(host.folder(old.JobID), "reported")
		host.eventually("it is noted as told", func() bool { _, err := os.Stat(told); return err == nil })
		for _, path := range []string{told, host.folder(runs.JobID)} {
			if err := os.Chtimes(path, past, past); err != nil {
				t.Fatal(err)
			}
		}
		// Looked for when a job ends.
		h.session.send(&protocol.JobStartFrame{Job: newer})
		host.is(h, newer.JobID, protocol.JobExited)
		host.eventually("the old job is forgotten", func() bool {
			_, err := os.Stat(host.folder(old.JobID))
			return os.IsNotExist(err)
		})
		h.session.send(&protocol.JobCheckFrame{JobIDs: []string{old.JobID, newer.JobID}})
		if got := host.is(h, old.JobID, protocol.JobUnknown); got.Code != nil {
			t.Fatalf("a forgotten job is %+v", got)
		}
		host.touch("go")
		host.is(h, runs.JobID, protocol.JobExited)
	})

	t.Run("[TC-PDAGENT-530] an agent without a folder for jobs says so and starts none", func(t *testing.T) {
		host := newJobHost(t)
		h := start(t, nil)
		h.welcome(nil)
		if framesOf[*protocol.HelloFrame](h)[0].Hello.Commands.Jobs {
			t.Fatal("hello.commands.jobs is true")
		}
		job := host.shell("touch started")
		h.session.send(&protocol.JobStartFrame{Job: job})
		if got := host.is(h, job.JobID, protocol.JobUnknown); jobCode(got) != jobs.CodeUnsupported {
			t.Fatalf("answered %+v", got)
		}
	})
}

// lines keeps what the agent logs.
type lines struct {
	mu   sync.Mutex
	text strings.Builder
}

func (l *lines) add(line string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.text.WriteString(line + "\n")
}

func (l *lines) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.String()
}

// [TC-PDAGENT-531] What a job is told stays between the agent and the command.
func TestJobsKeepTheirPrompt(t *testing.T) {
	t.Run("[TC-PDAGENT-531] input and environment are in no argument list, log, file or file name", func(t *testing.T) {
		const prompt, secret = "a-prompt-nobody-else-reads", "a-value-of-the-environment"
		t.Setenv("JOB_SPEC_VALUE", secret)
		t.Setenv("PDMUX_TOKEN", "not-for-jobs")
		host, logged := newJobHost(t), &lines{}
		h := host.welcomed(func(o *Options) {
			o.Logger = log.New(log.Options{Sink: logged.add, Level: log.LevelDebug})
		})
		job := host.shell(`read -r said; [ "$said" = "$(cat want)" ] && echo heard; [ "$JOB_SPEC_VALUE" = "$(cat value)" ] && echo given; echo "run $PDMUX_RUN_ID token $PDMUX_TOKEN."; while [ ! -e go ]; do sleep 0.05; done; exit 5`)
		for name, text := range map[string]string{"want": prompt, "value": secret} {
			if err := os.WriteFile(host.file(name), []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		stdin := prompt + "\n"
		job.Stdin = &stdin
		run := protocol.ExecContext{RunID: newJobID(), WorkflowID: newJobID(), NodeID: "node-of-the-spec"}
		job.Context = &run
		h.session.send(&protocol.JobStartFrame{Job: job})
		host.eventually("what it was told", func() bool {
			_, output, _ := told(h, job.JobID)
			return strings.Contains(host.printed(output), "token")
		})
		hidden := []string{prompt, secret, "not-for-jobs", run.RunID, run.NodeID}
		look := func(when string) {
			t.Helper()
			if argvs, _ := filepath.Glob("/proc/[0-9]*/cmdline"); runtime.GOOS == "linux" {
				for _, path := range argvs {
					argv, _ := os.ReadFile(path)
					for _, text := range hidden {
						if bytes.Contains(argv, []byte(text)) {
							t.Errorf("%s: %q is in an argument list: %q", when, text, argv)
						}
					}
				}
			}
			for _, text := range hidden {
				if strings.Contains(logged.String(), text) {
					t.Errorf("%s: %q is in the log", when, text)
				}
			}
			_ = filepath.WalkDir(host.dir, func(path string, entry os.DirEntry, err error) error {
				if err != nil || entry.IsDir() {
					return err
				}
				content, _ := os.ReadFile(path)
				for _, text := range hidden {
					// What the command printed is the command's own.
					if strings.Contains(path, text) || bytes.Contains(content, []byte(text)) && !strings.HasPrefix(entry.Name(), "stdout") {
						t.Errorf("%s: %q is in %s", when, text, path)
					}
				}
				return nil
			})
		}
		look("while it runs")
		host.touch("go")
		end := host.is(h, job.JobID, protocol.JobExited)
		if end.Stdout != "heard\ngiven\nrun "+run.RunID+" token .\n" {
			t.Errorf("the command was told %q", end.Stdout)
		}
		look("after its end")
		if !strings.Contains(logged.String(), job.JobID) || strings.Contains(logged.String(), "JOB_SPEC_VALUE") {
			t.Errorf("the log: %s", logged)
		}
	})
}
