package session_test

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
)

func factory(cols, rows int, directory string) (session.Process, error) {
	resolved, err := term.ResolveTarget(protocol.TerminalTarget{Kind: protocol.TerminalShell}, nil)
	if err != nil {
		return nil, err
	}
	return term.Spawn(term.Spec{File: resolved.File, Args: resolved.Args, Cols: cols, Rows: rows, Dir: directory})
}

// shells is factory for a test that Windows runs: the test ends after the shells
// it started. Engine.Close only asks them to end and returns, so the last test of
// the package left its shells running on the CI machine. An empty session list does
// not say that they ended either, so this waits for the processes themselves.
// Elsewhere the engine reaps its shells, and a second wait here would race with it.
func shells(t *testing.T) session.Factory {
	return func(cols, rows int, directory string) (session.Process, error) {
		process, err := factory(cols, rows, directory)
		if err != nil || runtime.GOOS != "windows" {
			return process, err
		}
		// The handle is opened now, so it names this shell after its number is reused.
		shell, err := os.FindProcess(*process.Pid())
		if err != nil {
			t.Errorf("cannot watch the shell: %v", err)
			return process, nil
		}
		t.Cleanup(func() {
			if err := ended(shell, 20*time.Second); err != nil {
				t.Errorf("shell %d: %v", shell.Pid, err)
			}
		})
		return process, nil
	}
}

// prompted waits until each shell of the engine has printed something, its prompt.
// A test that ends its shells right after it started them defers this after Close,
// so it runs before. Closing a Windows console while its shell is still starting can
// leave that shell running for good: a CI run had two of them after 20 s, while every
// shell whose output a test had read ended at once. That is the agent's to fix, not a test's.
func prompted(t *testing.T, engine *session.Engine) {
	t.Helper()
	if t.Failed() {
		return
	}
	for _, info := range engine.List() {
		eventually(t, func() bool {
			_, lines, err := engine.Tail(info.ID)
			return err != nil || strings.Join(lines, "") != ""
		})
	}
}

// ended waits for a process to end. One that outlives the limit is killed, and
// that is an error: nothing is left behind, and nobody takes it for a clean end.
func ended(process *os.Process, limit time.Duration) error {
	done := make(chan error, 1)
	go func() { _, err := process.Wait(); done <- err }()
	select {
	case err := <-done:
		return err
	case <-time.After(limit):
	}
	killed := process.Kill()
	select {
	case <-done:
		return fmt.Errorf("still running after %v, killed", limit)
	case <-time.After(10 * time.Second):
		return fmt.Errorf("still running after %v and a kill (%v)", limit, killed)
	}
}

func TestNativeShellEnd(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	t.Run("[TC-PDTERM-264] a process that does not end is killed and reported", func(t *testing.T) {
		command, _ := frozen(ctx, t, "")
		if err := ended(command.Process, 100*time.Millisecond); err == nil {
			t.Fatal("a running process passed for one that ended")
		}
		// Only a process that was not waited for yet can still be killed.
		if command.Process.Kill() == nil {
			t.Fatal("the process was left running")
		}
	})
	t.Run("[TC-PDTERM-264] a process that ended passes", func(t *testing.T) {
		command := exec.CommandContext(ctx, os.Args[0], "-test.run=^$")
		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
		if err := ended(command.Process, 20*time.Second); err != nil {
			t.Fatal(err)
		}
	})
}

// eventually returns as soon as the condition holds, so its deadline costs nothing on
// a fast machine. It was 5 s, and a GitHub-hosted Windows runner missed it twice with the
// agent unchanged: [TC-PDUI-237] in 2026-10 and [TC-PDTERM-026] in the v0.19.0 release,
// each passing again on a rerun. ConPTY start and teardown there take seconds.
func eventually(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("native session condition did not become true")
}

func TestNativePersistence(t *testing.T) {
	t.Run("[TC-PDTERM-023] native attachment preserves a shell without tmux", func(t *testing.T) {
		engine := session.NewEngine(shells(t))
		defer engine.Close()
		defer prompted(t, engine)
		large, info, err := engine.Open(session.Request{Action: "create", Name: "native", Cols: 120, Rows: 40})
		if err != nil {
			t.Fatal(err)
		}
		defer large.Close()
		if err := large.Apply(session.Request{Action: "input", Data: "echo NATIVE_SESSION_OK\r"}); err != nil {
			t.Fatal(err)
		}
		eventually(t, func() bool {
			lines, _, _ := engine.History(info.ID)
			return strings.Contains(ansi.Strip(strings.Join(lines, "\n")), "NATIVE_SESSION_OK")
		})
		large.Close()
		if len(engine.List()) != 1 {
			t.Fatal("disconnect ended the session")
		}
		reopened, again, err := engine.Open(session.Request{Action: "attach", ID: info.ID, Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer reopened.Close()
		if info.ID != again.ID || info.PID == nil || again.PID == nil || *info.PID != *again.PID {
			t.Fatal("attachment replaced the program")
		}
		// No restore record and no reboot: a missing ID is refused. Only a session
		// recorded in an earlier boot may be reopened (TC-PDTERM-154..156).
		if _, _, err := engine.Open(session.Request{Action: "attach", ID: "missing", Name: "native", Cols: 80, Rows: 24}); err == nil {
			t.Fatal("a missing ID silently created a shell")
		}
		if err := engine.Terminate(info.ID); err != nil {
			t.Fatal(err)
		}
		eventually(t, func() bool { return len(engine.List()) == 0 })
	})
	t.Run("[TC-PDTERM-022] viewers have independent geometry and cursor tracking", func(t *testing.T) {
		engine := session.NewEngine(shells(t))
		defer engine.Close()
		defer prompted(t, engine)
		large, info, err := engine.Open(session.Request{Action: "create", Name: "sizes", Cols: 120, Rows: 40})
		if err != nil {
			t.Fatal(err)
		}
		defer large.Close()
		small, _, err := engine.Open(session.Request{Action: "attach", ID: info.ID, Cols: 40, Rows: 12})
		if err != nil {
			t.Fatal(err)
		}
		defer small.Close()
		if err := small.Apply(session.Request{Action: "refresh"}); err != nil {
			t.Fatal(err)
		}
		select {
		case reply := <-small.Frames():
			if reply.Screen == nil || reply.Screen.CanvasCols != 120 || reply.Screen.Cols != 40 {
				t.Fatalf("wrong shared geometry: %+v", reply.Screen)
			}
		case <-time.After(time.Second):
			t.Fatal("no viewport")
		}
		if err := small.Apply(session.Request{Action: "viewport", X: 60, Y: 10}); err != nil {
			t.Fatal(err)
		}
		select {
		case reply := <-small.Frames():
			if reply.Screen == nil || reply.Screen.X != 60 || reply.Screen.Y != 10 || reply.Screen.Follow {
				t.Fatalf("pan failed: %+v", reply.Screen)
			}
		case <-time.After(time.Second):
			t.Fatal("no viewport")
		}
		// The owner leaving leaves the screen as it is; the remaining viewer owns
		// it only when it types, takes it, or the grace runs out (owner.go).
		large.Close()
		if err := small.Apply(session.Request{Action: "refresh"}); err != nil {
			t.Fatal(err)
		}
		select {
		case reply := <-small.Frames():
			if reply.Screen == nil || reply.Screen.CanvasCols != 120 || reply.Screen.Owner == nil || *reply.Screen.Owner {
				t.Fatalf("the owner leaving resized the screen or gave it away: %+v", reply.Screen)
			}
		case <-time.After(time.Second):
			t.Fatal("no viewport")
		}
	})
}

func TestLocalIPC(t *testing.T) {
	t.Run("[TC-PDTERM-026] authenticated IPC detaches without killing the session", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		root := t.TempDir()
		finished := make(chan error, 1)
		go func() { finished <- session.Serve(ctx, root, "test", shells(t)) }()
		client := &session.Client{Root: root}
		eventually(t, func() bool { _, err := client.Request(ctx, session.Request{Action: "ping"}); return err == nil })
		attachment, err := client.Attach(ctx, session.Request{Action: "create", Name: "ipc", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		id := attachment.Info.ID
		attachment.Close()
		reply, err := client.Request(ctx, session.Request{Action: "list"})
		if err != nil || len(reply.Sessions) != 1 {
			t.Fatalf("list: %+v %v", reply, err)
		}
		// Its prompt first, for the reason prompted gives.
		eventually(t, func() bool {
			reply, err := client.Request(ctx, session.Request{Action: "tail", ID: id})
			return err == nil && strings.Join(reply.Lines, "") != ""
		})
		if _, err := client.Request(ctx, session.Request{Action: "terminate", ID: id}); err != nil {
			t.Fatal(err)
		}
		// The program ends after terminate returns, and the engine then rewrites
		// restore.json in root. Stopping the engine first left that write racing
		// the test's removal of root ("directory not empty").
		eventually(t, func() bool {
			reply, err := client.Request(ctx, session.Request{Action: "list"})
			return err == nil && len(reply.Sessions) == 0
		})
		cancel()
		select {
		case err := <-finished:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("engine did not stop")
		}
	})
}

func TestNativeRename(t *testing.T) {
	t.Run("[TC-PDUI-237] renaming preserves UUID PTY history viewers and attachment", func(t *testing.T) {
		engine := session.NewEngine(shells(t))
		defer engine.Close()
		defer prompted(t, engine)
		view, original, err := engine.Open(session.Request{Action: "create", Name: "old", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		_ = view.Apply(session.Request{Action: "input", Data: "echo RENAME_PRESERVED\r"})
		eventually(t, func() bool {
			lines, _, _ := engine.History(original.ID)
			return strings.Contains(ansi.Strip(strings.Join(lines, "\n")), "RENAME_PRESERVED")
		})
		renamed, err := engine.Rename(original.ID, "new-name")
		if err != nil {
			t.Fatal(err)
		}
		if renamed.ID != original.ID || renamed.PID == nil || *renamed.PID != *original.PID || renamed.Attached != 1 {
			t.Fatalf("rename changed program: %+v", renamed)
		}
		lines, _, err := engine.History(original.ID)
		if err != nil || !strings.Contains(ansi.Strip(strings.Join(lines, "\n")), "RENAME_PRESERVED") {
			t.Fatal("rename lost history")
		}
		second, again, err := engine.Open(session.Request{Action: "attach", Name: "new-name", Cols: 40, Rows: 12})
		if err != nil {
			t.Fatal(err)
		}
		defer second.Close()
		if again.ID != original.ID || *again.PID != *original.PID {
			t.Fatal("new name replaced shell")
		}
		if _, _, err := engine.Open(session.Request{Action: "attach", Name: "old"}); err == nil {
			t.Fatal("old name still resolves")
		}
		other, otherInfo, err := engine.Open(session.Request{Action: "create", Name: "taken", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer other.Close()
		for _, name := range []string{"taken", "", "bad name", strings.Repeat("x", 33), "x;kill-session"} {
			if _, err := engine.Rename(original.ID, name); err == nil {
				t.Fatalf("accepted invalid/duplicate name %q", name)
			}
		}
		if _, err := engine.Rename("missing", "new-name"); err == nil {
			t.Fatal("missing UUID renamed")
		}
		if _, err := engine.Rename(original.ID, "new-name"); err != nil {
			t.Fatal("same name is not idempotent", err)
		}
		if len(engine.List()) != 2 || engine.List()[1].ID != otherInfo.ID {
			t.Fatal("rename changed other sessions")
		}
		_ = second.Apply(session.Request{Action: "input", Data: "echo AFTER_RENAME\r"})
		eventually(t, func() bool {
			lines, _, _ := engine.History(original.ID)
			return strings.Contains(ansi.Strip(strings.Join(lines, "\n")), "AFTER_RENAME")
		})
	})
}
