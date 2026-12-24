package update

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// A copy of this test binary stands in for the running agent: replacing the file of a
// running program is what differs between the systems.
const sleeperEnv = "PDMUX_TEST_SLEEPER"

func init() {
	if os.Getenv(sleeperEnv) != "" {
		time.Sleep(time.Minute)
		os.Exit(0)
	}
}

func copyOfSelf(t *testing.T, to, mark string) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	from, err := os.Open(self)
	if err != nil {
		t.Fatal(err)
	}
	defer from.Close()
	file, err := os.OpenFile(to, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err := io.Copy(file, from); err != nil {
		t.Fatal(err)
	}
	// Bytes after the program do not change what it does.
	if _, err := file.WriteString(mark); err != nil {
		t.Fatal(err)
	}
}

func markOf(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data[len(data)-5:])
}

func runSleeper(t *testing.T, exe string) (stop func()) {
	t.Helper()
	command := exec.Command(exe)
	command.Env = append(os.Environ(), sleeperEnv+"=1")
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	stop = func() { _ = command.Process.Kill(); _ = command.Wait() }
	t.Cleanup(stop)
	return stop
}

func TestNativeSwap(t *testing.T) {
	t.Run("[TC-PDAGENT-588][TC-PDAGENT-589] five updates that fail, each swapped and taken back while it runs, leave the old build and no pile of files", func(t *testing.T) {
		dir, stateDir := t.TempDir(), t.TempDir()
		exe := filepath.Join(dir, "pdmux-agent.exe")
		copyOfSelf(t, exe, "old--")
		for round := 1; round <= 5; round++ {
			stop := runSleeper(t, exe)
			copyOfSelf(t, exe+".new", fmt.Sprintf("bad-%d", round))
			if err := swap(exe, exe+".new", exe+".bak"); err != nil {
				t.Fatalf("round %d, swap: %v", round, err)
			}
			stop()
			if got := markOf(t, exe); got != fmt.Sprintf("bad-%d", round) {
				t.Fatalf("round %d: installed %q", round, got)
			}
			stop = runSleeper(t, exe)
			if err := restore(exe, exe+".bak"); err != nil {
				t.Fatalf("round %d, restore: %v", round, err)
			}
			stop()
			if got := markOf(t, exe); got != "old--" {
				t.Fatalf("round %d: %q is installed after it was taken back", round, got)
			}
			// The build that was put back starts.
			New(Options{ExePath: exe, StateDir: stateDir, ServerURL: "wss://pdmux.example.com", Version: "1.0.0"}).Startup()
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			var names []string
			for _, entry := range entries {
				names = append(names, entry.Name())
			}
			if want := []string{"pdmux-agent.exe", "pdmux-agent.exe.bak"}; !slices.Equal(names, want) {
				t.Fatalf("round %d left %v, want %v", round, names, want)
			}
		}
	})

	t.Run("[TC-PDAGENT-588] tells an ended process from a running one", func(t *testing.T) {
		exe := filepath.Join(t.TempDir(), "agent.exe")
		copyOfSelf(t, exe, "-----")
		command := exec.Command(exe)
		command.Env = append(os.Environ(), sleeperEnv+"=1")
		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
		pid := command.Process.Pid
		if !processAlive(pid) {
			t.Error("a running process was taken for ended")
		}
		_ = command.Process.Kill()
		_ = command.Wait()
		if processAlive(pid) {
			t.Error("an ended process still holds the update lock")
		}
	})

	t.Run("[TC-PDAGENT-590] on Windows only the supervised agent says it can restart, in words old servers know", func(t *testing.T) {
		got := Ability(map[string]string{EnvRestart: RestartService}, "windows", 100)
		if !got.CanRestart || got.RestartMode != protocol.RestartNone {
			t.Fatalf("supervised = %+v", got)
		}
		if got := Ability(map[string]string{}, "windows", 100); got.CanRestart {
			t.Fatalf("started by hand = %+v", got)
		}
	})
}
