//go:build linux || darwin

package jobs

import (
	"context"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// [TC-PDAGENT-534] A command never runs without somebody who keeps its time limit, however
// long its start takes and whatever ends its supervisor.
func TestJobSlowStart(t *testing.T) {
	waits := func(t *testing.T, limit time.Duration) {
		before := startWait
		startWait = limit
		t.Cleanup(func() { startWait = before })
	}

	t.Run("[TC-PDAGENT-534] a supervisor whose answer comes late is left to its job, which ends at its limit and when told", func(t *testing.T) {
		b := newBench(t)
		waits(t, 400*time.Millisecond)
		// The supervisor itself, with an answer that takes longer than the agent waits.
		late := b.file("late")
		script := "#!/bin/sh\nmkfifo \"$2/../said.$$\"\n{ sleep 1; cat; } <\"$2/../said.$$\" 3<&0 </dev/null <&3 &\nexec '" + b.self + "' \"$@\" >\"$2/../said.$$\"\n"
		if err := os.WriteFile(late, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		store := Open(b.root, late)
		store.Own(benchHost)
		defer letGo(store)
		timed, told := b.shell("exec sleep 300"), b.shell("exec sleep 300")
		timed.Timeout = 2 * time.Second
		for _, spec := range []Spec{timed, told} {
			if refused := store.Start(context.Background(), spec); refused != nil {
				t.Fatalf("refused: %+v", *refused)
			}
			if got := b.store.Look(spec.ID); got.State != protocol.JobRunning {
				t.Fatalf("after the agent stopped waiting it is %+v", got)
			}
		}
		b.stop(told.ID)
		if got := b.ended(told.ID, protocol.JobStopped); got.TimedOut {
			t.Errorf("told to end it is %+v", got)
		}
		if got := b.ended(timed.ID, protocol.JobExited); !got.TimedOut {
			t.Errorf("at its limit it is %+v", got)
		}
	})

	t.Run("[TC-PDAGENT-534] a supervisor given up before it wrote the job down never begins it", func(t *testing.T) {
		b := newBench(t)
		waits(t, 300*time.Millisecond)
		t.Setenv(diskName, "900ms")
		spec := b.shell("touch ran")
		refused := b.store.Start(context.Background(), spec)
		if refused == nil || refused.Code != CodeStartFailed {
			t.Fatalf("answered %+v", refused)
		}
		time.Sleep(900 * time.Millisecond)
		if _, err := os.Stat(b.file("ran")); err == nil || b.store.Look(spec.ID).State != protocol.JobUnknown {
			t.Fatalf("it ran: %v, %+v", err == nil, b.store.Look(spec.ID))
		}
	})

	t.Run("[TC-PDAGENT-534] a supervisor killed at any moment of a start leaves nothing that runs on", func(t *testing.T) {
		b := newBench(t)
		t.Setenv(diskName, "150ms")
		for _, after := range []time.Duration{0, 5 * time.Millisecond, 60 * time.Millisecond, 200 * time.Millisecond} {
			spec := b.shell("echo $$ > ran; exec sleep 300")
			_ = os.Remove(b.file("ran"))
			started := make(chan struct{})
			go func() { defer close(started); b.store.Start(context.Background(), spec) }()
			var rec record
			b.eventually("the job is written down", func() bool {
				root, err := b.store.open(spec.ID)
				if err != nil {
					return false
				}
				defer root.Close()
				found := false
				rec, found, _ = readRecord(root)
				return found
			})
			time.Sleep(after)
			rec.Supervisor.signal(syscall.SIGKILL)
			<-started
			b.eventually("the supervisor is gone", rec.Supervisor.gone)
			if got := b.store.Look(spec.ID); got.State != protocol.JobLost {
				t.Fatalf("killed after %s it is %+v", after, got)
			}
			time.Sleep(50 * time.Millisecond)
			if _, err := os.Stat(b.file("ran")); err == nil && b.alive(b.wrote("ran")) {
				t.Fatalf("killed after %s: the command goes on, and nobody knows", after)
			}
		}
	})

	t.Run("[TC-PDAGENT-529] a stop that finds no job yet keeps it from beginning", func(t *testing.T) {
		b := newBench(t)
		spec := b.shell("touch ran")
		// As a start of the agent before this one left it: the folder, and nothing written down.
		if err := os.MkdirAll(b.folder(spec.ID), folderMode); err != nil {
			t.Fatal(err)
		}
		b.stop(spec.ID)
		if refused := b.store.Start(context.Background(), spec); refused == nil || refused.Code != CodeStartFailed {
			t.Errorf("answered %+v", refused)
		}
		if _, err := os.Stat(b.file("ran")); err == nil {
			t.Error("it ran after the server was told there is none")
		}
		if left := b.store.every(); len(left) != 0 {
			t.Errorf("left %v", left)
		}
		// Asked to end a job nobody started, it makes nothing.
		b.stop(newID())
		if left := b.store.every(); len(left) != 0 {
			t.Errorf("left %v", left)
		}
	})

	t.Run("[TC-PDAGENT-534] the command finds itself as when it is started directly", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("read from /proc")
		}
		// Started under nohup, this process ignores SIGHUP and gives that to what it starts; a job's
		// command gets it from the supervisor, which listens for it. A signal with a handler is back
		// at its default in a child.
		hups := make(chan os.Signal, 1)
		signal.Notify(hups, syscall.SIGHUP)
		t.Cleanup(func() { signal.Stop(hups) })
		b := newBench(t)
		const script = `echo "$0" "$#" "$1"; ulimit -n; pwd; echo "$PWD"; grep -E '^Sig(Blk|Ign|Cgt)' /proc/self/status; ls /proc/self/fd | wc -l; cat; tr '\0' '\n' </proc/self/environ | sort; cat /proc/$$/comm`
		input := "the input\n"
		spec := b.shell(script)
		spec.Args, spec.Stdin = append(spec.Args, "name", "an 'argument' \U0001F600"), &input
		spec.Env = []string{"PATH=" + os.Getenv("PATH"), markName + "=" + os.Getenv(markName), "TWICE=1", "TWICE=2"}
		direct := exec.Command(spec.Command, spec.Args...)
		direct.Dir, direct.Env, direct.Stdin = spec.Cwd, spec.Env, strings.NewReader(input)
		want, err := direct.Output()
		if err != nil {
			t.Fatal(err)
		}
		b.start(spec)
		b.ended(spec.ID, protocol.JobExited)
		if got, stderr, _ := b.store.Output(spec.ID); got != string(want) || stderr != "" {
			t.Fatalf("got\n%s%s\nwant\n%s", got, stderr, want)
		}
	})
}

func (b *bench) alive(pid int) bool { return startOf(pid).Start != "" }

// A disk that does not take what a job needs.
func TestJobUnwritable(t *testing.T) {
	t.Run("[TC-PDAGENT-528] refuses a job it cannot write down, and never begins it", func(t *testing.T) {
		b := newBench(t)
		spec := b.shell("touch ran")
		// In the way of the record alone, so that the folder is claimed first.
		if err := os.MkdirAll(filepath.Join(b.folder(spec.ID), recordFile+".tmp"), folderMode); err != nil {
			t.Fatal(err)
		}
		refused := b.store.Start(context.Background(), spec)
		if refused == nil || refused.Code != CodeStartFailed || !strings.HasPrefix(refused.Message, "The job's folder cannot be written: ") {
			t.Errorf("answered %+v", refused)
		}
		// And not "another has it" the next time, which would be waited for.
		if again := b.store.Start(context.Background(), spec); again == nil || again.Message != refused.Message {
			t.Errorf("asked again: %+v", again)
		}
		if os.Getuid() != 0 { // root writes anywhere
			closed := b.shell("touch ran")
			if err := os.MkdirAll(b.folder(closed.ID), 0o500); err != nil {
				t.Fatal(err)
			}
			refused := b.store.Start(context.Background(), closed)
			if refused == nil || refused.Code != CodeStartFailed || !strings.HasPrefix(refused.Message, "The job's folder cannot be written: ") {
				t.Errorf("a closed folder: answered %+v", refused)
			}
		}
		time.Sleep(100 * time.Millisecond)
		if _, err := os.Stat(b.file("ran")); err == nil {
			t.Error("it ran")
		}
	})

	t.Run("[TC-PDAGENT-528] gives up on an end the disk never takes, which is then lost", func(t *testing.T) {
		if os.Getuid() == 0 {
			t.Skip("root writes anywhere")
		}
		b := newBench(t)
		t.Setenv(hasteName, "1")
		id := b.start(b.shell("while [ ! -e go ]; do sleep 0.02; done; exit 3"))
		keeper := b.record(id).Supervisor
		if err := os.Chmod(b.folder(id), 0o500); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(b.file("go"), nil, 0o600)
		b.eventually("the supervisor gave up", keeper.gone)
		for range 2 { // not written down either, so found again by each look
			if got := b.store.Look(id); got.State != protocol.JobLost || got.ExitCode != nil || got.Message == "" {
				t.Errorf("the job is %+v", got)
			}
		}
		if err := os.Chmod(b.folder(id), folderMode); err != nil {
			t.Fatal(err)
		}
		if got := b.agent(benchHost).Look(id); got.State != protocol.JobLost {
			t.Errorf("the next agent says %+v", got)
		}
	})
}
