//go:build linux || darwin

package jobs

import (
	"bytes"
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// [TC-PDAGENT-530] How many jobs run and how many are kept is bounded.
func TestJobBounds(t *testing.T) {
	t.Run("[TC-PDAGENT-530] runs so many at once and refuses the next", func(t *testing.T) {
		b := newBench(t)
		var specs, refused []Spec
		var all sync.WaitGroup
		var counting sync.Mutex
		for range MaxRunning + 2 {
			all.Add(1)
			go func() {
				defer all.Done()
				spec := b.shell("sleep 300")
				no := b.store.Start(context.Background(), spec)
				counting.Lock()
				defer counting.Unlock()
				if no == nil {
					specs = append(specs, spec)
				} else if refused = append(refused, spec); no.Code != CodeLimit {
					t.Errorf("one was refused with %+v", *no)
				}
			}()
		}
		all.Wait()
		if len(specs) != MaxRunning || len(refused) != 2 {
			t.Fatalf("%d run and %d were refused", len(specs), len(refused))
		}
		next := refused[0]
		next.Args = []string{"-c", "true"}
		if got := b.store.Look(next.ID); got.State != protocol.JobUnknown {
			t.Fatalf("the refused one is %+v", got)
		}
		b.start(specs[0]) // one that runs is no new one
		b.stop(specs[0].ID)
		b.start(next)
		b.ended(next.ID, protocol.JobExited)
		for _, spec := range specs[1:] {
			all.Add(1)
			go func() { defer all.Done(); b.store.Stop(context.Background(), spec.ID) }()
		}
		all.Wait()
	})

	t.Run("[TC-PDAGENT-530] keeps an ended job for a set time, and a running one for good", func(t *testing.T) {
		b := newBench(t)
		runs := b.start(b.shell("sleep 300"))
		now := time.Now()
		ago := func(d time.Duration) ending {
			return ending{State: protocol.JobExited, NotedAt: now.Add(-d).Unix()}
		}
		gone := record{StartedAt: 1, BootID: sys.BootID(), Supervisor: process{PID: 1 << 30, Start: "1"}}
		old := b.written(map[string]any{recordFile: gone, endFile: ago(9 * KeepFor), reportedFile: "", "stdout.0": "text"})
		recent := b.written(map[string]any{recordFile: gone, endFile: ago(9 * KeepFor), reportedFile: ""})
		for id, told := range map[string]time.Duration{old: KeepFor + time.Minute, recent: KeepFor - time.Minute} {
			if err := os.Chtimes(filepath.Join(b.folder(id), reportedFile), now.Add(-told), now.Add(-told)); err != nil {
				t.Fatal(err)
			}
		}
		unseen := b.written(map[string]any{recordFile: gone})
		unstarted, starting := b.written(map[string]any{claimFile: ""}), b.written(map[string]any{claimFile: ""})
		past := now.Add(-2 * unstartedFor)
		other := filepath.Join(b.root, benchHost, "not-a-job")
		if err := os.Mkdir(other, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, folder := range []string{b.folder(unstarted), b.folder(unseen), b.folder(runs), other} {
			if err := os.Chtimes(folder, past, past); err != nil {
				t.Fatal(err)
			}
		}
		if removed := b.store.Sweep(now); removed != 2 {
			t.Errorf("%d were removed", removed)
		}
		for id, want := range map[string]bool{old: false, unstarted: false, recent: true, unseen: true, starting: true, runs: true} {
			if _, err := os.Stat(b.folder(id)); (err == nil) != want {
				t.Errorf("kept %v, want %v: %v", err == nil, want, b.store.Look(id))
			}
		}
		if _, err := os.Stat(other); err != nil {
			t.Errorf("a folder that is no job's: %v", err)
		}
		// However long it runs.
		b.store.Sweep(now.Add(30 * KeepFor))
		if got := b.store.Look(runs); got.State != protocol.JobRunning {
			t.Fatalf("the running job is %+v", got)
		}
		b.stop(runs)
	})

	t.Run("[TC-PDAGENT-530] keeps the newest ended jobs, and a running one beside them", func(t *testing.T) {
		b := newBench(t)
		runs := b.start(b.shell("sleep 300"))
		now := time.Now()
		gone := record{StartedAt: 1, BootID: sys.BootID()}
		ids := make([]string, MaxKept+3)
		for i := range ids {
			ids[i] = b.written(map[string]any{recordFile: gone, endFile: ending{State: protocol.JobLost, NotedAt: 1}, reportedFile: ""})
			told := now.Add(-time.Duration(i) * time.Minute)
			if err := os.Chtimes(filepath.Join(b.folder(ids[i]), reportedFile), told, told); err != nil {
				t.Fatal(err)
			}
		}
		if removed := b.store.Sweep(now); removed != 3 {
			t.Errorf("%d were removed", removed)
		}
		for i, id := range ids {
			if _, err := os.Stat(b.folder(id)); (err == nil) != (i < MaxKept) {
				t.Errorf("the job %d back is kept: %v", i, err == nil)
			}
		}
		if got := b.store.Look(runs); got.State != protocol.JobRunning {
			t.Fatalf("the running job is %+v", got)
		}
		b.stop(runs)
	})
}

// [TC-PDAGENT-531] What a job was given is the command's alone.
func TestJobSecrets(t *testing.T) {
	t.Run("[TC-PDAGENT-531] leaves the prompt and the environment in no file, name or argument", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("every process's arguments are read from /proc")
		}
		b := newBench(t)
		prompt, value := "prompt-"+newID(), "value-"+newID()
		text := strings.Repeat("a line of it\n", 100_000) + prompt
		spec := b.shell(`cat > "$TMPDIR/got"; echo read; while [ ! -e go ]; do sleep 0.02; done; [ "$SECRET" ] && exit 9`)
		outside := t.TempDir()
		spec.Env = append(spec.Env, "SECRET="+value, "TMPDIR="+outside)
		spec.Stdin = &text

		search := func(when string) {
			t.Helper()
			found := 0
			procs, _ := activity.Processes()
			for _, proc := range procs {
				line, _ := os.ReadFile(filepath.Join("/proc", itoa(proc.PID), "cmdline"))
				if bytes.Contains(line, []byte(prompt)) || bytes.Contains(line, []byte(value)) {
					t.Errorf("%s: in the arguments of process %d", when, proc.PID)
				}
				if bytes.Contains(line, []byte(spec.ID)) {
					found++
				}
			}
			if when != "after" && found != 1 {
				t.Errorf("%s: %d processes have the job's folder as an argument, want its supervisor", when, found)
			}
			files := 0
			_ = filepath.WalkDir(os.Getenv("HOME"), func(path string, entry fs.DirEntry, err error) error {
				if err != nil {
					t.Errorf("%s: %v", when, err)
					return nil
				}
				content := []byte(nil)
				if !entry.IsDir() {
					files++
					content, _ = os.ReadFile(path)
				}
				for _, secret := range []string{prompt, value} {
					if strings.Contains(path, secret) || bytes.Contains(content, []byte(secret)) {
						t.Errorf("%s: in %s", when, entry.Name())
					}
				}
				return nil
			})
			if files < 3 {
				t.Errorf("%s: only %d files were looked at", when, files)
			}
		}
		id := b.start(spec)
		b.eventually("the command read its input", func() bool {
			stdout, _, _ := b.store.Output(id)
			return stdout == "read\n"
		})
		search("while it runs")
		_ = os.WriteFile(b.file("go"), nil, 0o600)
		if got := b.ended(id, protocol.JobExited); *got.ExitCode != 9 {
			t.Fatalf("the command did not get its environment: %+v", got)
		}
		if got, _ := os.ReadFile(filepath.Join(outside, "got")); string(got) != text {
			t.Fatalf("the command got %d bytes of %d", len(got), len(text))
		}
		search("after")
	})
}
