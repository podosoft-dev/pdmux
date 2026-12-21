package session

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// lateProcess is a shell that Kill does not end at once, as one that ignores the hang-up,
// and that can have ended before its last output was read.
type lateProcess struct {
	*restoreProcess
	ended atomic.Bool
}

func (p *lateProcess) Kill()       {}
func (p *lateProcess) Ended() bool { return p.ended.Load() }

// lateShells starts one lateProcess after the other.
func lateShells() (Factory, func() *lateProcess) {
	started := make(chan *lateProcess, MaxSessions)
	return func(int, int, string) (Process, error) {
		process := &lateProcess{restoreProcess: newRestoreProcess(NoProcess)}
		started <- process
		return process, nil
	}, func() *lateProcess { return <-started }
}

func TestClosingSettlesTheRecord(t *testing.T) {
	open := func(t *testing.T, engine *Engine, name string) Info {
		t.Helper()
		view, info, err := engine.Open(Request{Action: "create", Name: name})
		if err != nil {
			t.Fatal(err)
		}
		view.Close()
		return info
	}

	t.Run("[TC-PDTERM-286] an engine that has closed writes its record no more, whenever its shells end", func(t *testing.T) {
		root := t.TempDir()
		spawn, next := lateShells()
		engine := NewEngine(spawn)
		engine.EnableRestore(root, "boot-aaaa", nil)
		terminated := open(t, engine, "terminated")
		first := next()
		kept := open(t, engine, "kept")
		second := next()
		if err := engine.Terminate(terminated.ID); err != nil {
			t.Fatal(err)
		}
		closed := make(chan struct{})
		go func() { defer close(closed); engine.MarkClosing(); engine.Close() }()
		select {
		case <-closed:
		case <-time.After(3 * time.Second):
			t.Fatal("the engine's end waits for a shell that does not die")
		}
		if entries := readRestore(t, root).Entries; len(entries) != 1 || entries[0].UUID != kept.ID {
			t.Fatalf("the record is not settled when the engine has closed: %+v", entries)
		}
		// From here on the folder is somebody else's: whatever appears in it was written late.
		if err := os.Remove(filepath.Join(root, RestoreFile)); err != nil {
			t.Fatal(err)
		}
		engine.RefreshRestore()
		if _, err := engine.Rename(kept.ID, "renamed"); err != nil {
			t.Fatal(err)
		}
		first.end(nil)
		second.end(nil)
		waitRestore(t, func() bool { return len(engine.List()) == 0 })
		if left, err := os.ReadDir(root); err != nil || len(left) != 0 {
			t.Fatalf("the engine wrote after it had closed: %v %v", left, err)
		}
		if _, _, err := engine.Open(Request{Action: "create", Name: "late"}); err == nil || err.Error() != "SESSION_ENGINE_STOPPING" {
			t.Fatalf("a closed engine started a shell: %v", err)
		}
	})

	t.Run("[TC-PDTERM-286] a shell that had ended before the closing began is not restored, one that the closing ends is", func(t *testing.T) {
		root := t.TempDir()
		spawn, next := lateShells()
		engine := NewEngine(spawn)
		engine.EnableRestore(root, "boot-aaaa", nil)
		over := open(t, engine, "over")
		next().ended.Store(true) // its last output is not read yet, so the engine has not heard of it
		kept := open(t, engine, "kept")
		process := next()
		engine.MarkClosing()
		process.ended.Store(true)
		engine.Close()
		if entries := readRestore(t, root).Entries; len(entries) != 1 || entries[0].UUID != kept.ID {
			t.Fatalf("after the closing the record holds %+v, want only %s (not %s)", entries, kept.ID, over.ID)
		}
	})

	t.Run("[TC-PDTERM-286] Serve returns with the record settled and leaves nothing that writes it", func(t *testing.T) {
		root := t.TempDir()
		spawn, next := lateShells()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		served := make(chan error, 1)
		go func() { served <- Serve(ctx, root, "0.1.0-spec", spawn) }()
		client := &Client{Root: root, Version: "0.1.0-spec"}
		waitRestore(t, func() bool {
			_, err := client.Request(ctx, Request{Action: "ping"})
			return err == nil
		})
		view, err := client.Attach(ctx, Request{Action: "create", Name: "drawn", Cols: 80, Rows: 10})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		process := next()
		if _, err := client.Request(ctx, Request{Action: "terminate", ID: view.Info.ID}); err != nil {
			t.Fatal(err)
		}
		cancel()
		select {
		case <-served:
		case <-time.After(3 * time.Second):
			t.Fatal("Serve waits for a shell that does not die")
		}
		if entries := restoreEntriesAt(filepath.Join(root, RestoreFile)); len(entries) != 0 {
			t.Fatalf("a terminated session is still in the record: %+v", entries)
		}
		_ = os.Remove(filepath.Join(root, RestoreFile))
		process.end(nil)
		waitGone := time.Now().Add(300 * time.Millisecond)
		for time.Now().Before(waitGone) {
			if _, err := os.Stat(filepath.Join(root, RestoreFile)); err == nil {
				t.Fatal("the record was written after Serve had returned")
			}
			time.Sleep(5 * time.Millisecond)
		}
	})
}
