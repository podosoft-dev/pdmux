package term

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"

	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

const detachedProgram = "PDMUX_DETACHED_PROGRAM"

// detach is the program of the tests below: it leaves its console, so it cannot learn
// that the console closed. A shell that misses the event while it starts behaves the
// same, but only now and then; this one does every time.
func detach(t *testing.T, ready string) {
	if ok, _, err := windows.NewLazySystemDLL("kernel32.dll").NewProc("FreeConsole").Call(); ok == 0 {
		t.Fatal(err)
	}
	if err := os.WriteFile(ready, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Minute)
}

// watch opens a handle while the program runs, so it names this program after its
// number is reused. A program that a failed test leaves is ended through it.
func watch(t *testing.T, pid int) windows.Handle {
	t.Helper()
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if running(handle) {
			_ = windows.TerminateProcess(handle, 9)
			_, _ = windows.WaitForSingleObject(handle, 10_000)
		}
		_ = windows.CloseHandle(handle)
	})
	return handle
}

func running(handle windows.Handle) bool {
	state, _ := windows.WaitForSingleObject(handle, 0)
	return state != windows.WAIT_OBJECT_0
}

func spawnDetached(t *testing.T) (Process, windows.Handle) {
	t.Helper()
	ready := filepath.Join(t.TempDir(), "ready")
	process, err := Spawn(Spec{
		File: os.Args[0], Args: []string{"-test.run=^TestWindowsConPTYClose$"},
		Env: append(os.Environ(), detachedProgram+"="+ready), Cols: 80, Rows: 24,
	})
	if err != nil {
		t.Fatal(err)
	}
	handle := watch(t, *process.Pid())
	deadline := time.Now().Add(20 * time.Second)
	for {
		if _, err := os.Stat(ready); err == nil {
			return process, handle
		}
		if time.Now().After(deadline) {
			process.Kill()
			t.Fatal("the program did not leave its console")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// exitOf drains the process and returns its status, or fails after the limit.
func exitOf(t *testing.T, process Process, limit time.Duration) *int {
	t.Helper()
	go func() {
		for range process.Output() {
		}
	}()
	select {
	case code := <-process.Exit():
		return code
	case <-time.After(limit):
		t.Fatalf("no exit after %v", limit)
		return nil
	}
}

func TestWindowsConPTYClose(t *testing.T) {
	if ready := os.Getenv(detachedProgram); ready != "" {
		detach(t, ready)
		return
	}
	t.Run("[TC-PDTERM-266][TC-PDTERM-267] a program that missed its console closing is ended before its exit is told", func(t *testing.T) {
		process, program := spawnDetached(t)
		if !running(program) {
			t.Fatal("the program ended before its console closed")
		}
		process.Kill()
		code := exitOf(t, process, 10*time.Second)
		if running(program) {
			t.Fatal("the exit was told while the program runs")
		}
		if code != nil {
			t.Fatalf("killed code: %d", *code)
		}
		// 1 is what os.Process.Kill leaves: the agent ended it. It would end by itself
		// with 0, and the console's event leaves 0xC000013A.
		var status uint32
		if err := windows.GetExitCodeProcess(program, &status); err != nil || status != 1 {
			t.Fatalf("the program was not ended by the agent: %#x %v", status, err)
		}
	})
	t.Run("[TC-PDTERM-267] a session is listed until its program ended", func(t *testing.T) {
		process, program := spawnDetached(t)
		engine := session.NewEngine(func(int, int, string) (session.Process, error) { return process, nil })
		defer engine.Close()
		view, info, err := engine.Open(session.Request{Action: "create", Name: "detached", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		if err := engine.Terminate(info.ID); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(10 * time.Second)
		for len(engine.List()) != 0 {
			if time.Now().After(deadline) {
				t.Fatal("the session is still listed")
			}
			time.Sleep(10 * time.Millisecond)
		}
		if running(program) {
			t.Fatal("the session left the list while its program runs")
		}
	})
	t.Run("[TC-PDTERM-268] closing a terminal whose shell has ended touches nothing", func(t *testing.T) {
		other, neighbour := spawnDetached(t)
		shell := resolveShell(os.Getenv)
		process, err := Spawn(Spec{File: shell.File, Args: []string{"-NoLogo", "-NoProfile", "-Command", "exit 7"}, Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		watch(t, *process.Pid())
		// PowerShell takes seconds to start on a CI machine.
		if code := exitOf(t, process, 30*time.Second); code == nil || *code != 7 {
			t.Fatalf("exit: %v", code)
		}
		process.Kill()
		process.Kill()
		// Past the moment at which a close ends a program that still runs.
		time.Sleep(killGrace + 500*time.Millisecond)
		if !running(neighbour) {
			t.Fatal("closing one terminal ended the program of another")
		}
		other.Kill()
		other.Kill()
		if code := exitOf(t, other, 10*time.Second); code != nil || running(neighbour) {
			t.Fatalf("a second close: code %v, running %v", code, running(neighbour))
		}
	})
	t.Run("[TC-PDTERM-269] a closing terminal refuses input and a new size", func(t *testing.T) {
		process, _ := spawnDetached(t)
		process.Kill()
		if err := process.Write("late"); !errors.Is(err, os.ErrClosed) {
			t.Errorf("input: %v", err)
		}
		if err := process.Resize(100, 30); !errors.Is(err, os.ErrClosed) {
			t.Errorf("resize: %v", err)
		}
		exitOf(t, process, 10*time.Second)
	})
	t.Run("[TC-PDTERM-316] a console whose close does not return still tells the end", func(t *testing.T) {
		shell := resolveShell(os.Getenv)
		process, err := Spawn(Spec{File: shell.File, Args: []string{"-NoLogo", "-NoProfile", "-Command", "Start-Sleep 120"}, Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		program := watch(t, *process.Pid())
		// Closing the console waits for this lock, so it does not return until the
		// test is over, and the output's reader goes on waiting.
		held := process.(*windowsProcess)
		held.resizing.Lock()
		t.Cleanup(held.resizing.Unlock)
		engine := session.NewEngine(func(int, int, string) (session.Process, error) { return process, nil })
		defer engine.Close()
		// The size the shell was started with: another one would resize under that lock.
		view, info, err := engine.Open(session.Request{Action: "create", Name: "stuck", Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer view.Close()
		if err := engine.Terminate(info.ID); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(10 * time.Second)
		for len(engine.List()) != 0 {
			if time.Now().After(deadline) {
				t.Fatalf("the session is still listed, ended %v", held.Ended())
			}
			time.Sleep(10 * time.Millisecond)
		}
		if running(program) {
			t.Fatal("the session left the list while its program runs")
		}
		if held.ConsoleClosed() {
			t.Fatal("the console's close was not held")
		}
	})
}
