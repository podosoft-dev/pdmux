//go:build !windows

package activity

import (
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// [TC-PDAGENT-287] Two hooks of one terminal writing at once keep both prompt
// marks. Each is a read-modify-write of the same record; without a lock the
// second rename put back a record that never saw the first mark (a reviewer
// counted 80 lost of 300). A lost mark is a person's prompt never reported.
// Goroutines open the lock file separately, so they exclude each other as two
// hook processes do.
func TestHookStoreConcurrentPromptsKeepBothMarks(t *testing.T) {
	const tries = 300
	base := time.Unix(1_784_000_000, 0).UnixMilli()
	lost := 0
	for try := range tries {
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		update := HookUpdate{State: StateBusy, Event: "UserPromptSubmit", Prompt: true}
		at := []int64{base + int64(try)*10, base + int64(try)*10 + 1}
		var start, done sync.WaitGroup
		start.Add(1)
		for _, when := range at {
			done.Add(1)
			go func() {
				defer done.Done()
				start.Wait()
				if err := store.Apply("n-race", "claude", update, 600, when); err != nil {
					t.Error(err)
				}
			}()
		}
		start.Done()
		done.Wait()
		record, ok := store.Read("n-race")
		if !ok {
			t.Fatalf("try %d: no record", try)
		}
		seen := map[int64]bool{record.PromptAt: true}
		for _, mark := range record.Earlier {
			seen[mark.At] = true
		}
		if !seen[at[0]] || !seen[at[1]] {
			lost++
		}
	}
	if lost > 0 {
		t.Fatalf("%d of %d tries lost a prompt mark", lost, tries)
	}
}

// [TC-PDAGENT-288] A hook never waits long on a lock somebody holds: the CLI
// runs it under a 3 s timeout, and a hook that hangs holds up the CLI. After
// the bound it writes anyway, as before the lock, and the event is recorded.
func TestHookStoreLockIsBounded(t *testing.T) {
	store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
	if err := store.ensure(); err != nil {
		t.Fatal(err)
	}
	unlock, err := store.lock("n-stuck", time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	began := time.Now()
	update := HookUpdate{State: StateBusy, Event: "UserPromptSubmit", Prompt: true}
	if err := store.Apply("n-stuck", "claude", update, 600, 1_784_000_000_000); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(began); took > hookLockWait+500*time.Millisecond || took < hookLockWait/2 {
		t.Fatalf("Apply took %v beside a held lock; the bound is %v", took, hookLockWait)
	}
	if record, ok := store.Read("n-stuck"); !ok || record.PromptAt != 1_784_000_000_000 {
		t.Fatalf("the event was not recorded after the bound: %+v %v", record, ok)
	}
}
