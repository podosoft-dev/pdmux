package activity

import (
	"testing"
	"time"
)

// The rows a declined folder-trust question leaves, as Claude Code 2.1.346
// draws them, then a shell prompt that wraps over two rows.
var declined = []string{
	" Security guide",
	"",
	" ❯ No, exit",
	"   Yes, I trust this folder",
	"",
	" enter to confirm · esc to cancel",
	"",
	"Claude Code didn't start because this folder isn't trusted.",
	"podo@host:/home/podo/scratch/a-rather-long-project-fold",
	"er$",
}

const startLine = "cd -- /home/podo/scratch/proj && claude --model haiku --permission-mode plan"

// started is the screen once the CLI is in front: the old rows shifted up by
// shift, the command line where the prompt was, then what the CLI drew.
func started(old []string, shift int, cli ...string) Screen {
	lines := append([]string(nil), old[shift:len(old)-1]...)
	lines = append(lines, old[len(old)-1]+" cd -- /home/podo/scratch/proj && claud", "e --model haiku --permission-mode plan")
	lines = append(lines, cli...)
	return Screen{Lines: lines, CursorX: 2, CursorY: len(lines) - 1}
}

// readyPrompt is Claude Code's empty prompt; the cursor sits on its last row.
var readyPrompt = []string{" ▐▛███▛█   Claude Code v2.1.346", "────────", "  ⏸ plan mode on", "❯ "}

func TestLaunchRows(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "bash"}
	cli := Proc{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}
	front := fakeTable{procs: []Proc{shell, cli}}
	before := Screen{Lines: declined, CursorX: 4, CursorY: len(declined) - 1}
	judge := func(o *Observer, screen Screen) (string, string) {
		got := o.Begin().Observe(Target{Key: "t-a-1", ShellPID: 100, Screen: func() (Screen, bool) { return screen, true }})
		if got == nil {
			t.Fatal("not judged")
		}
		return got.State, got.Source
	}

	t.Run("[TC-PDAUTO-039] rows a declined question left above a started CLI are not its question", func(t *testing.T) {
		screen := started(declined, 0, readyPrompt...)
		if state, _ := judge(observerAt(t, front, &now, nil), screen); state != StateWaiting {
			t.Fatalf("without the launch the old rows should read as they did, got %s", state)
		}
		o := observerAt(t, front, &now, nil)
		o.Launching("t-a-1", before, startLine)
		if state, source := judge(o, screen); state != StateIdle || source != SourceScreen {
			t.Fatalf("the CLI waits at its empty prompt, read %s from %s: the old question's rows were read as its own", state, source)
		}
	})

	t.Run("[TC-PDAUTO-039] before the CLI draws, an earlier run's prompt is not its prompt", func(t *testing.T) {
		exited := []string{"❯ /exit", "────────", "  ❯ /exit      Exit the CLI", "podo@host:~/proj$"}
		screen := started(exited, 0)
		if state, _ := judge(observerAt(t, front, &now, nil), screen); state != StateIdle {
			t.Fatalf("without the launch the old prompt should read as idle, got %s", state)
		}
		o := observerAt(t, front, &now, nil)
		o.Launching("t-a-1", Screen{Lines: exited, CursorY: len(exited) - 1}, startLine)
		if state, _ := judge(o, screen); state != StateUnknown {
			t.Fatalf("nothing of the new run is on screen yet, read %s", state)
		}
	})

	t.Run("[TC-PDAUTO-039] the old rows are found after the CLI's rows pushed them up", func(t *testing.T) {
		o := observerAt(t, front, &now, nil)
		o.Launching("t-a-1", before, startLine)
		if state, _ := judge(o, started(declined, 4, readyPrompt...)); state != StateIdle {
			t.Fatalf("read %s", state)
		}
	})

	t.Run("[TC-PDAUTO-039] a question the new CLI asks below the old rows is still a question", func(t *testing.T) {
		o := observerAt(t, front, &now, nil)
		o.Launching("t-a-1", before, startLine)
		asks := started(declined, 0, " Do you want to proceed?", " ❯ 1. Yes", " enter to confirm · esc to cancel")
		if state, _ := judge(o, asks); state != StateWaiting {
			t.Fatalf("read %s", state)
		}
	})

	t.Run("[TC-PDAUTO-039] the launch is forgotten once its rows are gone or the shell is back", func(t *testing.T) {
		o := observerAt(t, front, &now, nil)
		o.Launching("t-a-1", before, startLine)
		cleared := Screen{Lines: []string{" Do you want to proceed?", " esc to cancel"}, CursorY: 1}
		if state, _ := judge(o, cleared); state != StateWaiting || len(o.launches) != 0 {
			t.Fatalf("read %s with %d launches kept", state, len(o.launches))
		}

		o.Launching("t-a-1", before, startLine)
		judge(o, started(declined, 0, readyPrompt...))
		back := fakeTable{procs: []Proc{{PID: 100, PPID: 1, PGID: 100, TPGID: 100, Comm: "bash"}}}
		o.snapshot = back.snapshot
		if state, _ := judge(o, before); state != StateShell || len(o.launches) != 0 {
			t.Fatalf("read %s with %d launches kept", state, len(o.launches))
		}
	})
}
