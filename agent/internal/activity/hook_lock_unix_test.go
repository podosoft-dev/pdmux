//go:build !windows

package activity

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"
)

// Two hooks of one terminal writing at once keep both prompt
// marks. Each is a read-modify-write of the same record; without a lock the
// second rename put back a record that never saw the first mark (a reviewer
// counted 80 lost of 300). A lost mark is a person's prompt never reported.
// Goroutines open the lock file separately, so they exclude each other as two
// hook processes do.
func TestHookStoreConcurrentPromptsKeepBothMarks(t *testing.T) {
	t.Run("[TC-PDAGENT-287] two hooks of one terminal writing at once keep both prompt marks", func(t *testing.T) {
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
	})
}

// A hook never waits long on a lock somebody holds: the CLI
// runs it under a 3 s timeout, and a hook that hangs holds up the CLI. After
// the bound it writes anyway, beside the record (TC-PDAGENT-305), and the
// event is recorded.
func TestHookStoreLockIsBounded(t *testing.T) {
	t.Run("[TC-PDAGENT-288] a hook waits on a held lock up to its bound, then writes beside the record and the event is recorded", func(t *testing.T) {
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
	})
}

// Appending to a terminal's record of tool calls is bounded
// the same way: the hook appends there too, under the CLI's timeout. Past the
// bound the line is appended without the lock, and nothing is lost.
func TestToolRecordAppendIsBounded(t *testing.T) {
	t.Run("[TC-PDAGENT-260] appending to a terminal's record of tool calls is bounded, and the line is not lost", func(t *testing.T) {
		record := ToolRecord{Dir: filepath.Join(t.TempDir(), "activity")}
		at := time.Unix(1_784_000_000, 0)
		if err := record.Append("n-stuck", ToolLine{Kind: LineStart, At: at.UnixMilli(), ID: "t1", Tool: "Bash"}, at); err != nil {
			t.Fatal(err)
		}
		file, err := record.path("n-stuck")
		if err != nil {
			t.Fatal(err)
		}
		_, unlock, err := lockRecord(file)
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		began := time.Now()
		go func() {
			done <- record.Append("n-stuck", ToolLine{Kind: LineStart, At: at.Add(time.Second).UnixMilli(), ID: "t2", Tool: "Edit"}, at.Add(time.Second))
		}()
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(hookLockWait + 2*time.Second):
			unlock()
			t.Fatalf("Append was still waiting on the held lock after %v; the bound is %v", time.Since(began), hookLockWait)
		}
		if took := time.Since(began); took > hookLockWait+500*time.Millisecond || took < hookLockWait/2 {
			t.Fatalf("Append took %v beside a held lock; the bound is %v", took, hookLockWait)
		}
		unlock()
		lines, err := record.Read("n-stuck", at.Add(2*time.Second))
		if err != nil || len(lines) != 2 || lines[1].Tool != "Edit" {
			t.Fatalf("after the bound: %+v %v", lines, err)
		}
	})
}

// A line appended without the lock is not lost to a
// compaction that runs at the same time. The holder reads the record, waits
// past the bound while the hook appends unlocked, and then replaces the record
// (measured 2026-12-14: the line went with the old file and Append answered
// nil). The line is in the old file before the replace, so it is carried over.
func TestToolRecordAppendSurvivesACompaction(t *testing.T) {
	t.Run("[TC-PDAGENT-261] a line appended without the lock is not lost to a compaction at the same time", func(t *testing.T) {
		record := ToolRecord{Dir: filepath.Join(t.TempDir(), "activity")}
		at := time.Unix(1_784_000_000, 0)
		if err := record.Append("n-busy", ToolLine{Kind: LineStart, At: at.UnixMilli(), ID: "t1", Tool: "Bash"}, at); err != nil {
			t.Fatal(err)
		}
		file, err := record.path("n-busy")
		if err != nil {
			t.Fatal(err)
		}
		held, unlock, err := lockRecord(file)
		if err != nil {
			t.Fatal(err)
		}
		info, err := held.Stat()
		if err != nil {
			t.Fatal(err)
		}
		lines, end, err := readWholeLines(held, info.Size())
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			done <- record.Append("n-busy", ToolLine{Kind: LineStart, At: at.Add(time.Second).UnixMilli(), ID: "t2", Tool: "Edit"}, at.Add(time.Second))
		}()
		// The holder looks again only once the unlocked line is in the old file.
		for began := time.Now(); ; time.Sleep(10 * time.Millisecond) {
			if grown, err := held.Stat(); err == nil && grown.Size() > info.Size() {
				break
			}
			if time.Since(began) > hookLockWait+3*time.Second {
				unlock()
				t.Fatal("the unlocked line never reached the record")
			}
		}
		if err := replaceLocked(record.Dir, file, held, end, compact(lines, at)); err != nil {
			t.Fatal(err)
		}
		unlock()
		appended := <-done
		kept, err := record.Read("n-busy", at.Add(2*time.Second))
		if err != nil {
			t.Fatal(err)
		}
		if len(kept) != 2 || kept[1].ID != "t2" {
			t.Fatalf("a compaction beside an unlocked append lost the line (Append answered %v): %+v", appended, kept)
		}
		if appended != nil && !errors.Is(appended, ErrRecordReplaced) {
			t.Fatal(appended)
		}
	})
}

// A line that goes into the old file after a compaction has
// replaced it is in a file nobody reads, and the writer says so.
func TestToolRecordUnlockedAppendAfterAReplaceIsAnError(t *testing.T) {
	t.Run("[TC-PDAGENT-304] a line that goes into the old file after a compaction replaced it is an error to its writer", func(t *testing.T) {
		record := ToolRecord{Dir: filepath.Join(t.TempDir(), "activity")}
		at := time.Unix(1_784_000_000, 0)
		if err := record.Append("n-late", ToolLine{Kind: LineStart, At: at.UnixMilli(), ID: "t1", Tool: "Bash"}, at); err != nil {
			t.Fatal(err)
		}
		file, err := record.path("n-late")
		if err != nil {
			t.Fatal(err)
		}
		held, unlock, err := lockRecord(file)
		if err != nil {
			t.Fatal(err)
		}
		defer unlock()
		late, closeLate, locked, err := lockRecordWithin(file, 0)
		if err != nil || locked {
			t.Fatalf("the writer took a held lock: %v %v", locked, err)
		}
		defer closeLate()
		info, err := held.Stat()
		if err != nil {
			t.Fatal(err)
		}
		lines, end, err := readWholeLines(held, info.Size())
		if err != nil {
			t.Fatal(err)
		}
		if err := replaceLocked(record.Dir, file, held, end, compact(lines, at)); err != nil {
			t.Fatal(err)
		}
		encoded, _ := json.Marshal(ToolLine{Kind: LineStart, At: at.UnixMilli(), ID: "t2", Tool: "Edit"})
		if err := appendUnlocked(late, file, append(encoded, '\n')); !errors.Is(err, ErrRecordReplaced) {
			t.Fatalf("a line written to the replaced file answered %v", err)
		}
	})
}

// A hook that holds the lock past the bound never puts its
// older state back over a later one. The holder (a tool call: busy) read the
// record and stopped; the Stop after it gave up waiting and wrote idle; the
// holder then wrote. Measured 2026-12-14: the record said busy, and a run
// waiting for idle waited to its limit.
func TestHookStoreLateHolderKeepsTheLaterState(t *testing.T) {
	t.Run("[TC-PDAGENT-305] a hook that holds the lock past the bound never puts its older state back over a later one", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "activity")
		const pid = 600
		base := int64(1_784_000_000_000)
		if err := (&HookStore{Dir: dir}).Apply("n-late", "claude", HookUpdate{State: StateBusy, Event: "UserPromptSubmit", Prompt: true}, pid, base); err != nil {
			t.Fatal(err)
		}
		read, proceed := make(chan struct{}), make(chan struct{})
		holder := &HookStore{Dir: dir, stall: func() { close(read); <-proceed }}
		done := make(chan error, 1)
		go func() {
			done <- holder.Apply("n-late", "claude", HookUpdate{State: StateBusy, Event: "PreToolUse"}, pid, base+1)
		}()
		<-read
		if err := (&HookStore{Dir: dir}).Apply("n-late", "claude", HookUpdate{State: StateIdle, Event: "Stop", Ended: "done"}, pid, base+2); err != nil {
			t.Fatal(err)
		}
		close(proceed)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		record, ok := (&HookStore{Dir: dir}).Read("n-late")
		if !ok || record.State != StateIdle || record.Event != "Stop" {
			t.Fatalf("the late PreToolUse put its state back over the Stop: %+v %v", record, ok)
		}
		if record.PromptAt != base {
			t.Fatalf("the prompt mark was lost: %+v", record)
		}
	})
}

// An event that reached its hook first and takes the lock
// second keeps the later event's state, and still adds its prompt in its
// place among the others.
func TestHookStoreEarlierEventAddsOnlyItsPrompt(t *testing.T) {
	t.Run("[TC-PDAGENT-306] an event that takes the lock second keeps the later event's state and adds its prompt in its place", func(t *testing.T) {
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		const pid = 600
		base := int64(1_784_000_000_000)
		if err := store.ApplyAt("n-order", "claude", HookUpdate{State: StateBusy, Event: "UserPromptSubmit", Prompt: true, PromptTag: "first"}, pid, base, 100); err != nil {
			t.Fatal(err)
		}
		if err := store.ApplyAt("n-order", "claude", HookUpdate{State: StateIdle, Event: "Stop", Ended: "done"}, pid, base+20, 300); err != nil {
			t.Fatal(err)
		}
		if err := store.ApplyAt("n-order", "claude", HookUpdate{State: StateBusy, Event: "UserPromptSubmit", Prompt: true, PromptTag: "second"}, pid, base+10, 200); err != nil {
			t.Fatal(err)
		}
		record, ok := store.Read("n-order")
		if !ok || record.State != StateIdle || record.Event != "Stop" || record.Seq != 300 {
			t.Fatalf("an earlier event replaced a later state: %+v %v", record, ok)
		}
		if record.PromptTag != "second" || record.PromptSeq != 200 || len(record.Earlier) != 1 || record.Earlier[0].Tag != "first" {
			t.Fatalf("the earlier prompt is not in its place: %+v", record)
		}
		// An earlier event of a run that is over changes nothing.
		if err := store.ApplyAt("n-order", "claude", HookUpdate{State: StateBusy, Event: "UserPromptSubmit", Prompt: true, PromptTag: "old run"}, pid-1, base+5, 150); err != nil {
			t.Fatal(err)
		}
		if again, _ := store.Read("n-order"); again.PromptTag != "second" || again.PID != pid || len(again.Earlier) != 1 {
			t.Fatalf("an earlier run's prompt joined this run: %+v", again)
		}
	})
}

// A record left beside the record past the bound is folded in
// by the next hook that takes the lock, and goes with the terminal.
func TestHookStoreFoldsLateRecords(t *testing.T) {
	t.Run("[TC-PDAGENT-307] a record left beside the record is folded in by the next hook with the lock, and goes with the terminal", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "activity")
		store := &HookStore{Dir: dir}
		const pid = 600
		base := int64(1_784_000_000_000)
		if err := store.ApplyAt("n-fold", "claude", HookUpdate{State: StateBusy, Event: "UserPromptSubmit", Prompt: true, PromptTag: "a"}, pid, base, 100); err != nil {
			t.Fatal(err)
		}
		unlock, err := store.lock("n-fold", time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if err := store.ApplyAt("n-fold", "claude", HookUpdate{State: StateIdle, Event: "Stop"}, pid, base+1, 200); err != nil {
			t.Fatal(err)
		}
		unlock()
		late, err := store.latePath("n-fold")
		if err != nil {
			t.Fatal(err)
		}
		if entries, _ := os.ReadDir(late); len(entries) != 1 {
			t.Fatalf("past the bound the event was not left beside the record: %v", entries)
		}
		if record, _ := store.Read("n-fold"); record.State != StateIdle || record.PromptTag != "a" {
			t.Fatalf("a read did not take the late record: %+v", record)
		}
		if err := store.ApplyAt("n-fold", "claude", HookUpdate{State: StateBusy, Event: "UserPromptSubmit", Prompt: true, PromptTag: "b"}, pid, base+2, 300); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(late); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("the late record was not folded in: %v", err)
		}
		if record, _ := store.Read("n-fold"); record.State != StateBusy || record.PromptTag != "b" || len(record.Earlier) != 1 || record.Earlier[0].Tag != "a" {
			t.Fatalf("after the fold: %+v", record)
		}
		unlock, err = store.lock("n-fold", time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if err := store.ApplyAt("n-fold", "claude", HookUpdate{State: StateIdle, Event: "Stop"}, pid, base+3, 400); err != nil {
			t.Fatal(err)
		}
		unlock()
		if err := store.Remove("n-fold"); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(late); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("the late records outlived the terminal: %v", err)
		}
		if _, ok := store.Read("n-fold"); ok {
			t.Fatal("a removed terminal still has a record")
		}
	})
}

// The stamps are read on the monotonic clock, which starts
// again at every boot: a record left from an earlier boot, its stamps high,
// never outranks an event of this boot, and is not this run's even when the
// PID came round again.
func TestHookStoreOtherBootNeverOutranks(t *testing.T) {
	t.Run("[TC-PDAGENT-334] a record of an earlier boot never outranks this boot, nor is it this run when its PID came round again", func(t *testing.T) {
		if id := BootID(); runtime.GOOS == "linux" && (len(id) != 36 || BootID() != id) {
			t.Fatalf("the boot id on linux is %q", id)
		}
		dir := filepath.Join(t.TempDir(), "activity")
		boot := "before"
		store := &HookStore{Dir: dir, boot: func() string { return boot }}
		const pid = 600
		base := int64(1_784_000_000_000)
		busy := HookUpdate{State: StateBusy, Event: "UserPromptSubmit", Prompt: true, PromptTag: "before", Conversation: "c-before", ConversationTranscript: "/t/before.jsonl"}
		if err := store.ApplyAt("n-boot", "claude", busy, pid, base, 9_000_000_000_000); err != nil {
			t.Fatal(err)
		}
		if record, _ := store.Read("n-boot"); record.Boot != "before" {
			t.Fatalf("the record does not say its boot: %+v", record)
		}
		// The host restarted; the same PID, a stamp near the clock's start.
		boot = "after"
		if err := store.ApplyAt("n-boot", "claude", HookUpdate{State: StateIdle, Event: "SessionStart"}, pid, base+60_000, 5_000_000_000); err != nil {
			t.Fatal(err)
		}
		record, ok := store.Read("n-boot")
		if !ok || record.State != StateIdle || record.Event != "SessionStart" || record.Boot != "after" {
			t.Fatalf("a record from before the restart outranked this boot's event: %+v %v", record, ok)
		}
		if record.PromptAt != 0 || record.Conversation != "" || record.ConversationTranscript != "" {
			t.Fatalf("this boot's run took the prompt or the conversation of the last boot's: %+v", record)
		}

		// A record from the last boot left beside this boot's, as a late writer
		// leaves it: the reader still takes this boot's, and none of the other's prompts.
		if err := store.writeLate("n-boot", HookRecord{Adapter: "claude", State: StateBusy, Event: "PreToolUse", PID: pid, At: base, Seq: 9_500_000_000_000, Boot: "before", PromptAt: base, PromptTag: "left"}); err != nil {
			t.Fatal(err)
		}
		if again, _ := store.Read("n-boot"); again.State != StateIdle || again.Boot != "after" || again.PromptAt != 0 {
			t.Fatalf("a late record from the last boot outranked this boot's: %+v", again)
		}
		// A record with no boot, as one written before the field, is another boot's.
		if err := store.Write("n-old", HookRecord{Adapter: "claude", State: StateBusy, Event: "PreToolUse", PID: pid, At: base, Seq: 9_000_000_000_000}); err != nil {
			t.Fatal(err)
		}
		if err := store.ApplyAt("n-old", "claude", HookUpdate{State: StateIdle, Event: "Stop", Ended: "done"}, pid, base+1, 5_000_000_000); err != nil {
			t.Fatal(err)
		}
		if again, _ := store.Read("n-old"); again.State != StateIdle {
			t.Fatalf("a record with no boot outranked this boot's event: %+v", again)
		}
	})
}
