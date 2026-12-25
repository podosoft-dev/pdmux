package term

import (
	"context"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func windowsOutput(t *testing.T, process Process) (<-chan string, <-chan struct{}) {
	t.Helper()
	chunks := make(chan string, 128)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer close(chunks)
		for bytes := range process.Output() {
			chunks <- string(bytes)
		}
	}()
	return chunks, done
}

// Extend the actual shell startup command so removing its encoding setup makes
// the Unicode regression fail again.
func windowsCommand(shell Resolved, script string) []string {
	args := append([]string{"-NoProfile"}, shell.Args...)
	if index := slices.Index(args, "-Command"); index >= 0 {
		args[index+1] += "; " + script
		return args
	}
	return append(args, "-Command", script)
}

func TestWindowsConPTY(t *testing.T) {
	t.Run("[TC-PDDESKTOP-018] preserves Unicode, resize and final output before exit", func(t *testing.T) {
		shell := resolveShell(os.Getenv)
		process, err := Spawn(Spec{File: shell.File, Args: windowsCommand(shell, "$s = [Console]::ReadLine(); Write-Output ('RESULT:' + $s); Write-Output ('SIZE:' + [Console]::WindowWidth); exit 7"), Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer process.Kill()
		chunks, done := windowsOutput(t, process)
		if err := process.Resize(112, 36); err != nil {
			t.Fatal(err)
		}
		if err := process.Write("PDMux \uD55C\uAE00🙂\r\n"); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		var output strings.Builder
		for {
			select {
			case chunk, ok := <-chunks:
				if !ok {
					goto drained
				}
				output.WriteString(chunk)
			case <-ctx.Done():
				t.Fatalf("timeout: %q", output.String())
			}
		}
	drained:
		<-done
		select {
		case code := <-process.Exit():
			if code == nil || *code != 7 {
				t.Fatalf("exit: %v", code)
			}
		case <-ctx.Done():
			t.Fatal("missing exit after output drained")
		}
		if !strings.Contains(output.String(), "RESULT:PDMux \uD55C\uAE00🙂") || !strings.Contains(output.String(), "SIZE:112") {
			t.Fatalf("output: %q", output.String())
		}
	})
	t.Run("[TC-PDDESKTOP-018][TC-PDTERM-263] closes only its console and reports a killed process", func(t *testing.T) {
		shell := resolveShell(os.Getenv)
		process, err := Spawn(Spec{File: shell.File, Args: []string{"-NoLogo", "-NoProfile", "-Command", "Write-Output READY; Start-Sleep 120"}, Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		// Opened while the shell runs, so it still names this one after it ended.
		running, err := os.FindProcess(*process.Pid())
		if err != nil {
			process.Kill()
			t.Fatal(err)
		}
		// A failed check must not leave the shell to its sleep. After a clean end
		// this does nothing.
		defer func() { _ = running.Kill() }()
		chunks, _ := windowsOutput(t, process)
		timer := time.NewTimer(20 * time.Second)
		defer timer.Stop()
		var output string
		for !strings.Contains(output, "READY") {
			select {
			case chunk := <-chunks:
				output += chunk
			case <-timer.C:
				t.Fatal("not ready")
			}
		}
		process.Kill()
		process.Kill()
		// Drain concurrently, including output emitted during ClosePseudoConsole.
		go func() {
			for range chunks {
			}
		}()
		select {
		case code := <-process.Exit():
			if code != nil {
				t.Fatalf("killed code: %d", *code)
			}
		case <-timer.C:
			t.Fatal("console survived Kill")
		}
		// Through a handle of the test's own, and not by what Exit says: the test must
		// not end before the shell did.
		ended := make(chan error, 1)
		go func() { _, err := running.Wait(); ended <- err }()
		select {
		case err := <-ended:
			if err != nil {
				t.Fatal(err)
			}
		case <-timer.C:
			t.Fatal("the shell outlived its console")
		}
	})
}

func TestNativeWindowsScheduling(t *testing.T) {
	t.Run("[TC-PDAGENT-627] the console yields to the relay", func(t *testing.T) {
		priority := func(h windows.Handle) uint32 {
			t.Helper()
			class, err := windows.GetPriorityClass(h)
			if err != nil {
				t.Fatal(err)
			}
			return class
		}
		before := priority(windows.CurrentProcess())
		p, err := Spawn(Spec{File: "cmd.exe", Args: []string{"/d", "/q"}, Cols: 80, Rows: 24})
		if err != nil {
			t.Fatal(err)
		}
		defer p.Kill()
		windowsOutput(t, p)
		h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_SET_INFORMATION, false, uint32(*p.Pid()))
		if err != nil {
			t.Fatal(err)
		}
		defer windows.CloseHandle(h)
		if got := priority(h); got != windows.BELOW_NORMAL_PRIORITY_CLASS && got != windows.IDLE_PRIORITY_CLASS {
			t.Fatalf("class %x", got)
		}
		if err := windows.SetPriorityClass(h, windows.IDLE_PRIORITY_CLASS); err != nil {
			t.Fatal(err)
		}
		if err := lowerTerminalPriority(*p.Pid()); err != nil || priority(h) != windows.IDLE_PRIORITY_CLASS {
			t.Fatalf("idle priority changed: %v", err)
		}
		if priority(windows.CurrentProcess()) != before {
			t.Fatal("parent priority changed")
		}
	})
}
