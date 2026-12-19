//go:build linux || darwin

package jobs

import (
	"context"
	"os"
	"runtime"
	"slices"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// [TC-PDAGENT-529] The end of a job is the end of every process it started, and of no
// other.
func TestJobStop(t *testing.T) {
	// deaf ignores being asked; away left the job's session and then lost its parent.
	const family = `
trap '' TERM
(sh -c 'trap "" TERM; echo $$ > deaf; while :; do sleep 0.05; done' &)
command -v setsid > /dev/null && (setsid sh -c 'echo $$ > away; exec sleep 300' &)
echo ready > ready
while :; do sleep 0.05; done`
	start := func(b *bench, limit time.Duration) (id string, members []process) {
		b.Helper()
		spec := b.shell(family)
		spec.Timeout = limit
		b.start(spec)
		b.eventually("the family is there", func() bool { _, err := os.Stat(b.file("ready")); return err == nil })
		names := []string{"deaf"}
		if runtime.GOOS == "linux" { // becomeReaper, and setsid
			names = append(names, "away")
		}
		members = []process{*b.record(spec.ID).Child}
		for _, name := range names {
			if member := startOf(b.wrote(name)); member.Start != "" {
				members = append(members, member)
			} else if limit == time.Minute { // a short limit may have passed by now
				b.Fatalf("%s does not run", name)
			}
		}
		return spec.ID, members
	}
	gone := func(b *bench, members []process) {
		b.Helper()
		for i, member := range members {
			if member.is() {
				b.Errorf("process %d of the job still runs: %q", i, argv(member.PID))
			}
		}
	}

	t.Run("[TC-PDAGENT-529] ends a child that ignores it and one that left the session", func(t *testing.T) {
		b := newBench(t)
		beside, job := b.bystander(), b.start(b.shell("sleep 300"))
		id, members := start(b, time.Minute)
		b.stop(id)
		gone(b, members)
		got := b.store.Look(id)
		if got.State != protocol.JobStopped || got.ExitCode == nil || *got.ExitCode != -1 || got.EndedAt == nil || got.TimedOut {
			t.Fatalf("the end is %+v", got)
		}
		if !beside.is() || b.store.Look(job).State != protocol.JobRunning {
			t.Fatal("what is not the job's was ended with it")
		}
		b.stop(job)
		b.stop(job) // over already
	})

	t.Run("[TC-PDAGENT-529] believes two empty looks in a row, and no failed one", func(t *testing.T) {
		// A pid no process has, so that nothing real is signalled.
		const pid = 1 << 30
		member := []activity.Proc{{PID: pid, PPID: 7, PGID: pid, Start: "1"}}
		looks := []struct {
			procs []activity.Proc
			ok    bool
		}{{member, true}, {nil, true}, {member, true}, {nil, true}, {nil, false}, {nil, true}, {nil, true}}
		taken := 0
		processes = func() ([]activity.Proc, bool) {
			look := looks[min(taken, len(looks)-1)]
			taken++
			return look.procs, look.ok
		}
		defer func() { processes = activity.Processes }()
		if !endTree(process{pid, "1"}, time.Second) || taken != len(looks) {
			t.Fatalf("gone after %d looks, want %d", taken, len(looks))
		}
		// The same pid with another start is another process, and so are its children.
		looks = looks[:1]
		looks[0].procs = append(member, activity.Proc{PID: pid + 1, PPID: pid, PGID: pid, Start: "2"})
		left := tree{known: map[int]string{pid: "0"}}
		if now, ok := left.look(); !ok || len(now.running)+len(now.groups) != 0 {
			t.Fatalf("a later process is taken for the job's: %+v", now)
		}
		// An orphan that ended is the supervisor's to ask about; its own command is cmd.Wait's.
		looks[0].procs = []activity.Proc{{PID: pid, PPID: 7, PGID: pid, Zombie: true}, {PID: pid + 1, PPID: 7, PGID: pid, Zombie: true}}
		keeper := tree{self: 7, command: pid, known: map[int]string{}}
		if now, _ := keeper.look(); len(now.running) != 0 || !slices.Equal(now.orphans, []int{pid + 1}) {
			t.Fatalf("the ended processes are %+v", now)
		}
		looks[0].procs = append(member, activity.Proc{PID: pid + 1, PPID: pid, PGID: pid, Start: "2"})
		left = tree{known: map[int]string{pid: "1"}}
		if now, _ := left.look(); len(now.running) != 2 || len(now.groups) != 1 {
			t.Fatalf("the job's processes are %+v", now)
		}
	})

	t.Run("[TC-PDAGENT-529] ends a program that is another process each time it is looked at", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("needs becomeReaper")
		}
		b := newBench(t)
		hop := "trap '' TERM; echo >> hops; sh ./hop & exit"
		if err := os.WriteFile(b.file("hop"), []byte(hop), 0o600); err != nil {
			t.Fatal(err)
		}
		hops := func() int64 {
			info, err := os.Stat(b.file("hops"))
			if err != nil {
				return 0
			}
			return info.Size()
		}
		// The command itself stays, so that the job is not over by itself.
		id := b.start(b.shell("sh ./hop; sleep 300"))
		b.eventually("it goes from process to process", func() bool { return hops() > 50 })
		b.stop(id)
		after := hops()
		time.Sleep(100 * time.Millisecond)
		if now := hops(); now != after {
			t.Fatalf("it went on after the job was stopped: %d, then %d", after, now)
		}
	})

	t.Run("[TC-PDAGENT-529] lets a command end in its own way first", func(t *testing.T) {
		b := newBench(t)
		b.Setenv(graceName, "10s")
		id := b.start(b.shell(`trap 'echo bye; exit 4' TERM; echo on > ready; while :; do sleep 0.02; done`))
		b.eventually("it listens", func() bool { _, err := os.Stat(b.file("ready")); return err == nil })
		b.stop(id)
		got := b.store.Look(id)
		if stdout, _, _ := b.store.Output(id); got.State != protocol.JobStopped || got.ExitCode == nil || *got.ExitCode != 4 || stdout != "bye\n" {
			t.Fatalf("the end is %+v after %q", got, stdout)
		}
	})

	t.Run("[TC-PDAGENT-529] ends everything at the time limit", func(t *testing.T) {
		b := newBench(t)
		id, members := start(b, time.Second)
		got := b.ended(id, protocol.JobExited)
		gone(b, members)
		if !got.TimedOut || got.ExitCode == nil || *got.ExitCode != -1 || got.Message == "" {
			t.Fatalf("the end is %+v", got)
		}
	})

	t.Run("[TC-PDAGENT-529] says when it could not see the job end", func(t *testing.T) {
		b := newBench(t)
		b.Setenv(graceName, "700ms")
		before := stopWait
		stopWait = 200 * time.Millisecond
		defer func() { stopWait = before }()
		id := b.start(b.shell(`trap '' TERM; echo on > ready; while :; do sleep 0.02; done`))
		b.eventually("it is deaf", func() bool { _, err := os.Stat(b.file("ready")); return err == nil })
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if b.store.Stop(ctx, id) || b.store.Stop(context.Background(), id) {
			t.Fatal("a job that runs was called stopped")
		}
		if got := b.store.Look(id); got.State != protocol.JobRunning {
			t.Fatalf("the job is %+v", got)
		}
		b.ended(id, protocol.JobStopped)
		if !b.store.Stop(context.Background(), newID()) {
			t.Fatal("a job that is not there was not stopped")
		}
	})

	t.Run("[TC-PDAGENT-529] leaves what a command left behind when it ended by itself", func(t *testing.T) {
		b := newBench(t)
		id := b.start(b.shell(`sleep 300 > /dev/null 2>&1 & echo $! > left`))
		left := b.pid("left")
		b.ended(id, protocol.JobExited)
		if !left.is() {
			t.Fatal("a program the command left running was ended")
		}
		left.signal(syscall.SIGKILL)
		// With its output open as well: the end is not waited for.
		id = b.start(b.shell(`sleep 300 & echo $! > holds; exit 5`))
		holds := b.pid("holds")
		if got := b.ended(id, protocol.JobExited); *got.ExitCode != 5 {
			t.Fatalf("the end is %+v", got)
		}
		holds.signal(syscall.SIGKILL)
	})
}
