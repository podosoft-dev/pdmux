//go:build linux || darwin

package jobs

import (
	"context"
	"os"
	"slices"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// otherHost is what another server calls this machine.
const otherHost = "0b0b0b0b-0000-4000-8000-000000000002"

// [TC-PDAGENT-533] A job is the host's whose server asked for it, and no other agent's on the
// same state folder.
func TestJobsOfTwoHosts(t *testing.T) {
	there := func(b *bench, host, id string) bool {
		_, err := os.Stat(b.folderOf(host, id))
		return err == nil
	}
	dead := record{StartedAt: 1, BootID: sys.BootID(), Supervisor: process{PID: 1 << 30, Start: "1"}, Child: &process{PID: 1 << 30, Start: "1"}}
	noted := func(at time.Time) ending { return ending{State: protocol.JobExited, NotedAt: at.Unix()} }

	t.Run("[TC-PDAGENT-533] another host's agent knows nothing of a job and cannot end it", func(t *testing.T) {
		b := newBench(t)
		other := b.agent(otherHost)
		id := b.start(b.shell("echo secret; exec sleep 300"))
		b.eventually("it printed", func() bool { text, _ := b.store.Tail(id, Stdout, 0, 100); return len(text) > 0 })
		if ids := other.IDs(); len(ids) != 0 {
			t.Errorf("it would tell of %v", ids)
		}
		if got := other.Look(id); got.State != protocol.JobUnknown || got.StartedAt != nil {
			t.Errorf("it says %+v", got)
		}
		if text, _ := other.Tail(id, Stdout, 0, 100); len(text) != 0 {
			t.Errorf("it reads %q", text)
		}
		if stdout, _, _ := other.Output(id); stdout != "" {
			t.Errorf("it reads %q", stdout)
		}
		other.MarkReported(id)
		if !other.Stop(context.Background(), id) {
			t.Error("there is such a job for it")
		}
		if got := b.store.Look(id); got.State != protocol.JobRunning || !b.record(id).Child.is() {
			t.Fatalf("the job is %+v", got)
		}
		if ids := b.store.IDs(); !slices.Equal(ids, []string{id}) {
			t.Errorf("its own agent tells of %v", ids)
		}
		// The machine is one, and so is the bound on what runs on it.
		if got := other.running(); got != 1 {
			t.Errorf("%d jobs run here", got)
		}
		// By another name of the same host's server the agent is the same.
		again := b.agent(benchHost)
		if !again.Stop(context.Background(), id) || again.Look(id).State != protocol.JobStopped {
			t.Fatalf("its own next agent: %+v", again.Look(id))
		}
	})

	t.Run("[TC-PDAGENT-533] [TC-PDAGENT-634] an agent no server has welcomed starts, tells and removes nothing, and ends what is lost", func(t *testing.T) {
		b := newBench(t)
		id := b.start(b.shell("exec sleep 300"))
		old := b.written(map[string]any{recordFile: dead, endFile: noted(time.Now().Add(-9 * KeepFor))})
		letGo(b.store) // so that nothing but its own doubt keeps it from removing
		fresh := b.agent("")
		if fresh.Sweep(time.Now()) != 0 || !there(b, benchHost, old) {
			t.Error("it removed a file that can be its own")
		}
		if refused := fresh.Start(context.Background(), b.shell("true")); refused == nil {
			t.Error("it started a job for nobody")
		}
		if ids := fresh.IDs(); len(ids) != 0 || fresh.Look(id).State != protocol.JobUnknown {
			t.Errorf("it would tell of %v, %+v", ids, fresh.Look(id))
		}
		rec := b.record(id)
		if left := fresh.EndLost(); left != 1 || !rec.Child.is() {
			t.Fatal("a job that is kept was ended")
		}
		rec.Supervisor.signal(syscall.SIGKILL)
		b.eventually("the supervisor is gone", rec.Supervisor.gone)
		if left := fresh.EndLost(); left != 0 || !rec.Child.gone() {
			t.Fatal("what a dead supervisor left still runs")
		}
	})

	t.Run("[TC-PDAGENT-533] what an earlier host left is ended and removed by the agent that is there", func(t *testing.T) {
		b := newBench(t)
		letGo(b.store) // the agent was removed
		runs, lost := b.start(b.shell("exec sleep 300")), b.start(b.shell("exec sleep 300"))
		letGo(b.store)
		now := time.Now()
		old := b.written(map[string]any{recordFile: dead, endFile: noted(now.Add(-KeepFor - time.Minute))})
		recent := b.written(map[string]any{recordFile: dead, endFile: noted(now.Add(-KeepFor + time.Minute))})
		rec := b.record(lost)
		rec.Supervisor.signal(syscall.SIGKILL)
		b.eventually("the supervisor is gone", rec.Supervisor.gone)

		next := b.agent(otherHost)
		if removed := next.Sweep(now); removed != 1 || there(b, benchHost, old) || !there(b, benchHost, recent) {
			t.Errorf("%d were removed; the old one is there: %v, the recent one: %v", removed, there(b, benchHost, old), there(b, benchHost, recent))
		}
		if rec.Child.is() || b.store.Look(lost).State != protocol.JobLost {
			t.Errorf("what lost its supervisor is %+v", b.store.Look(lost))
		}
		if ids := next.IDs(); len(ids) != 0 {
			t.Errorf("it would tell of %v", ids)
		}
		next.Sweep(now.Add(30 * KeepFor))
		if got := b.store.Look(runs); got.State != protocol.JobRunning || there(b, benchHost, recent) {
			t.Errorf("the running one is %+v, the other is there: %v", got, there(b, benchHost, recent))
		}
		b.stop(runs)
	})

	t.Run("[TC-PDAGENT-533] leaves the files of an agent that is there, and of one that may be", func(t *testing.T) {
		b := newBench(t)
		letGo(b.store)
		now := time.Now()
		untold := b.written(map[string]any{recordFile: dead, endFile: noted(now.Add(-9 * KeepFor))})
		other := b.agent(otherHost)
		other.IDs()
		for _, host := range []string{benchHost, ""} { // welcomed, and started while its server is away
			owner := b.agent(host)
			owner.EndLost()
			if removed := other.Sweep(now); removed != 0 || !there(b, benchHost, untold) {
				t.Fatalf("host %q: %d removed while its agent is there", host, removed)
			}
			letGo(owner)
		}
		// One that turned out to be a third host holds no other's.
		third := b.agent("")
		third.EndLost()
		third.Own("0b0b0b0b-0000-4000-8000-000000000003")
		third.IDs()
		if removed := other.Sweep(now); removed != 1 {
			t.Fatalf("%d removed once nobody is there for them", removed)
		}
	})
}
