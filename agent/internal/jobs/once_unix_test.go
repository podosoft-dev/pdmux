//go:build linux || darwin

package jobs

import (
	"context"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// [TC-PDAGENT-529] One id is one job.
func TestJobOnce(t *testing.T) {
	count := func(b *bench) int {
		text, _ := os.ReadFile(b.file("starts"))
		return strings.Count(string(text), "\n")
	}

	t.Run("[TC-PDAGENT-529] starts one job for an id that is asked for again", func(t *testing.T) {
		b := newBench(t)
		spec := b.shell("echo $$ >> starts; while [ ! -e go ]; do sleep 0.02; done")
		b.start(spec)
		b.eventually("it started", func() bool { return count(b) == 1 })
		b.start(spec)
		shouted := spec
		shouted.ID = strings.ToUpper(spec.ID)
		b.start(shouted)
		if got := b.store.Look(shouted.ID); got.ID != shouted.ID || got.State != protocol.JobRunning {
			t.Fatalf("the same id in capitals is %+v", got)
		}
		_ = os.WriteFile(b.file("go"), nil, 0o600)
		b.ended(spec.ID, protocol.JobExited)
		b.start(spec) // it ended, and is still the job with this id
		time.Sleep(200 * time.Millisecond)
		if count(b) != 1 {
			t.Fatalf("%d jobs were started", count(b))
		}
	})

	t.Run("[TC-PDAGENT-529] starts one job for an id that is asked for at the same moment", func(t *testing.T) {
		b := newBench(t)
		for round := 0; round < 3; round++ {
			spec := b.shell("echo $$ >> starts; sleep 0.3")
			var all sync.WaitGroup
			gate := make(chan struct{})
			for range 4 {
				all.Add(1)
				// A store each: agents that know nothing of one another.
				go func() {
					defer all.Done()
					<-gate
					if refused := b.agent(benchHost).Start(context.Background(), spec); refused != nil {
						t.Errorf("refused: %+v", *refused)
					}
				}()
			}
			close(gate)
			all.Wait()
			b.ended(spec.ID, protocol.JobExited)
			if got := count(b); got != round+1 {
				t.Fatalf("after %d ids %d jobs were started", round+1, got)
			}
		}
	})

	t.Run("[TC-PDAGENT-529] gives up on a supervisor that says nothing, and ends it", func(t *testing.T) {
		b := newBench(t)
		before := startWait
		startWait = 300 * time.Millisecond
		defer func() { startWait = before }()
		mute := b.file("mute")
		if err := os.WriteFile(mute, []byte("#!/bin/sh\nexec sleep 300\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		for _, executable := range []string{mute, b.file("not-there")} {
			spec := b.shell("true")
			store := Open(b.root, executable)
			store.Own(benchHost)
			refused := store.Start(context.Background(), spec)
			if refused == nil || refused.Code != CodeStartFailed || refused.Message == "" {
				t.Errorf("answered %+v", refused)
			}
			if _, err := os.Stat(b.folder(spec.ID)); err == nil {
				t.Error("its folder is still there")
			}
		}
	})

	t.Run("[TC-PDAGENT-529] refuses what cannot start, and forgets it", func(t *testing.T) {
		b := newBench(t)
		missing, nowhere, endless, escape := b.shell("true"), b.shell("true"), b.shell("true"), b.shell("true")
		missing.Command = b.file("no-such-program")
		nowhere.Cwd = b.file("no-such-folder")
		endless.Timeout = 0
		escape.ID = "../" + newID()
		for _, want := range []struct {
			spec Spec
			code string
		}{{missing, CodeNotFound}, {nowhere, CodeStartFailed}, {endless, CodeStartFailed}, {escape, CodeStartFailed}} {
			refused := b.store.Start(context.Background(), want.spec)
			if refused == nil || refused.Code != want.code || refused.Message == "" {
				t.Errorf("%s in %s was answered %+v, want %s", want.spec.Command, want.spec.Cwd, refused, want.code)
			}
			if got := b.store.Look(want.spec.ID); got.State != protocol.JobUnknown {
				t.Errorf("what never started is %+v", got)
			}
		}
		if left := b.store.every(); len(left) != 0 {
			t.Errorf("folders of jobs that never started: %v", left)
		}
		missing.Command = "/bin/sh"
		b.start(missing)
		b.ended(missing.ID, protocol.JobExited)
	})
}
