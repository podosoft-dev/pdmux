//go:build linux || darwin

package jobs

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// graceName carries stopGrace to the supervisors a spec starts, which are processes of
// their own.
const graceName = "JOBS_SPEC_GRACE"

// diskName is how long a supervisor's disk takes for a file, hasteName has it give up on one
// soon.
const (
	diskName  = "JOBS_SPEC_DISK"
	hasteName = "JOBS_SPEC_HASTE"
)

// benchHost is the host a spec's agent is.
const benchHost = "0b0b0b0b-0000-4000-8000-000000000001"

// markName is in the environment of everything a spec starts, so that what it left can be
// found.
const markName = "JOBS_SPEC_MARK"

// TestMain makes this binary what the agent's is: a supervisor with the argument "job".
// The other is an agent that starts a job and stays.
func TestMain(m *testing.M) {
	if len(os.Args) > 2 {
		switch os.Args[1] {
		case Argument:
			if grace, err := time.ParseDuration(os.Getenv(graceName)); err == nil {
				stopGrace = grace
			}
			if slow, err := time.ParseDuration(os.Getenv(diskName)); err == nil {
				syncFile = func(*os.File) error { time.Sleep(slow); return nil }
			}
			if os.Getenv(hasteName) != "" {
				endTries, endPause = 3, 10*time.Millisecond
			}
			os.Exit(Supervise(os.Args[2], os.Stdin, os.Stdout))
		case "full":
			_ = json.NewEncoder(os.Stdout).Encode(fillDisk(os.Args[2]))
			os.Exit(0)
		case "agent":
			var spec Spec
			if err := json.NewDecoder(os.Stdin).Decode(&spec); err != nil {
				os.Exit(1)
			}
			executable, _ := os.Executable()
			store := Open(os.Args[2], executable)
			store.Own(benchHost)
			fmt.Println(store.Start(context.Background(), spec) == nil)
			select {}
		}
	}
	os.Exit(m.Run())
}

// bench is a spec's own host: folders, environment and the processes it starts.
type bench struct {
	*testing.T
	root, work string
	self       string // this binary
	store      *Store
}

func newBench(t *testing.T) *bench {
	t.Helper()
	home := t.TempDir()
	mark := newID()
	t.Setenv("HOME", home)
	t.Setenv("PDMUX_STATE_DIR", filepath.Join(home, "state"))
	t.Setenv("PDMUX_CONFIG", filepath.Join(home, "agent.json"))
	t.Setenv(markName, mark)
	t.Setenv(graceName, "300ms")
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	b := &bench{T: t, root: filepath.Join(home, "state", "jobs"), work: t.TempDir(), self: self}
	b.store = b.agent(benchHost)
	t.Cleanup(func() {
		// A supervisor needs a moment to go after it wrote the end.
		var left []process
		for wait := time.Now().Add(3 * time.Second); time.Now().Before(wait); time.Sleep(20 * time.Millisecond) {
			if left = marked(mark); len(left) == 0 {
				return
			}
		}
		for _, p := range left {
			t.Errorf("the spec left process %d: %q", p.PID, argv(p.PID))
			p.signal(syscall.SIGKILL)
		}
	})
	return b
}

// agent is the store of an agent of this machine that a server welcomed as host, or, when
// that is "", that none has yet. Its folders stay held until it lets them go.
func (b *bench) agent(host string) *Store {
	b.Helper()
	store := Open(b.root, b.self)
	store.Own(host)
	b.Cleanup(func() { letGo(store) })
	return store
}

// letGo is the end of the process of an agent, for what it held.
func letGo(store *Store) {
	for _, file := range store.held {
		_ = file.Close()
	}
	store.held = nil
}

// marked are the live processes with this mark in their environment. Only Linux tells.
func marked(mark string) (found []process) {
	if runtime.GOOS != "linux" {
		return nil
	}
	procs, _ := activity.Processes()
	for _, proc := range procs {
		environ, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", proc.PID))
		if err == nil && bytes.Contains(environ, []byte(markName+"="+mark)) && !proc.Zombie {
			found = append(found, process{proc.PID, proc.Start})
		}
	}
	return found
}

func argv(pid int) []string {
	table, ok := activity.Snapshot()
	if !ok {
		return nil
	}
	return table.Argv(pid)
}

func itoa(n int) string { return strconv.Itoa(n) }

func newID() string {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	return fmt.Sprintf("%x-%x-%x-%x-%x", raw[:4], raw[4:6], raw[6:8], raw[8:10], raw[10:])
}

// shell is a job that runs a script in the spec's work folder.
func (b *bench) shell(script string) Spec {
	return Spec{ID: newID(), Command: "/bin/sh", Args: []string{"-c", script}, Cwd: b.work, Env: os.Environ(), Timeout: time.Minute}
}

func (b *bench) start(spec Spec) string {
	b.Helper()
	if refused := b.store.Start(context.Background(), spec); refused != nil {
		b.Fatalf("the job did not start: %+v", *refused)
	}
	return spec.ID
}

func (b *bench) stop(id string) {
	b.Helper()
	if !b.store.Stop(context.Background(), id) {
		b.Fatalf("the job was not stopped: %+v", b.store.Look(id))
	}
}

func (b *bench) eventually(what string, check func() bool) {
	b.Helper()
	for wait := time.Now().Add(20 * time.Second); time.Now().Before(wait); time.Sleep(10 * time.Millisecond) {
		if check() {
			return
		}
	}
	b.Fatalf("never: %s", what)
}

// ended waits for a job's end and wants it to be this one.
func (b *bench) ended(id string, state protocol.JobState) Status {
	b.Helper()
	var last Status
	b.eventually("the job ends", func() bool { last = b.store.Look(id); return last.State != protocol.JobRunning })
	if last.State != state {
		b.Fatalf("the job is %s, want %s: %+v", last.State, state, last)
	}
	return last
}

func (b *bench) file(name string) string { return filepath.Join(b.work, name) }

// wrote waits for a pid a script wrote.
func (b *bench) wrote(name string) (pid int) {
	b.Helper()
	b.eventually("a pid in "+name, func() bool {
		text, _ := os.ReadFile(b.file(name))
		pid, _ = strconv.Atoi(strings.TrimSpace(string(text)))
		return strings.HasSuffix(string(text), "\n")
	})
	return pid
}

// pid is the process that wrote it, which runs.
func (b *bench) pid(name string) process {
	b.Helper()
	p := startOf(b.wrote(name))
	if p.Start == "" {
		b.Fatalf("%s does not run", name)
	}
	return p
}

// bystander is a process that is no job's.
func (b *bench) bystander() process {
	b.Helper()
	cmd := exec.Command("sleep", "300")
	if err := cmd.Start(); err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	return startOf(cmd.Process.Pid)
}

func (b *bench) folder(id string) string { return b.folderOf(benchHost, id) }

func (b *bench) folderOf(host, id string) string {
	return filepath.Join(b.root, host, strings.ToLower(id))
}

func (b *bench) record(id string) record {
	b.Helper()
	var rec record
	text, err := os.ReadFile(filepath.Join(b.folder(id), recordFile))
	if err == nil {
		err = json.Unmarshal(text, &rec)
	}
	if err != nil {
		b.Fatal(err)
	}
	return rec
}

// written makes a job's folder by hand, as a supervisor left it.
func (b *bench) written(files map[string]any) string {
	b.Helper()
	return b.writtenFor(benchHost, files)
}

func (b *bench) writtenFor(host string, files map[string]any) string {
	b.Helper()
	id := newID()
	if err := os.MkdirAll(b.folderOf(host, id), folderMode); err != nil {
		b.Fatal(err)
	}
	for name, value := range files {
		text, ok := value.(string)
		if !ok {
			raw, _ := json.Marshal(value)
			text = string(raw)
		}
		if err := os.WriteFile(filepath.Join(b.folderOf(host, id), name), []byte(text), fileMode); err != nil {
			b.Fatal(err)
		}
	}
	return id
}
