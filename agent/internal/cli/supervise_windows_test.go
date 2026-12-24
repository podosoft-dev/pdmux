package cli

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// This test binary stands in for the agent, and for the session engine the agent starts.
const standInEnv = "PDMUX_TEST_STAND_IN"

func init() {
	dir := os.Getenv(standInEnv)
	if dir == "" {
		return
	}
	if os.Getenv(standInEnv+"_ENGINE") != "" {
		time.Sleep(time.Minute)
		os.Exit(0)
	}
	engine := exec.Command(os.Args[0])
	engine.Env = append(os.Environ(), standInEnv+"_ENGINE=1")
	engine.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP}
	if err := engine.Start(); err != nil {
		os.Exit(9)
	}
	name := filepath.Join(dir, strconv.Itoa(os.Getpid()))
	if os.WriteFile(name+".tmp", []byte(strconv.Itoa(engine.Process.Pid)), 0o600) != nil || os.Rename(name+".tmp", name+".pid") != nil {
		os.Exit(9)
	}
	time.Sleep(time.Minute)
	os.Exit(0)
}

func eventually(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if done() {
			return
		}
	}
	t.Fatalf("not in time: %s", what)
}

func TestNativeSuperviseOnWindows(t *testing.T) {
	t.Run("[TC-PDAGENT-586][TC-PDAGENT-587] a killed agent comes back, it ends with its supervisor, and the sessions stay", func(t *testing.T) {
		dir := t.TempDir()
		self, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		t.Setenv(standInEnv, dir)
		// The supervisor is a process of its own, so that it can be killed.
		supervisor := exec.Command(self, "-test.run=^TestSupervisorProcess$")
		supervisor.Env = append(os.Environ(), standInEnv+"=", standInEnv+"_DIR="+dir)
		if err := supervisor.Start(); err != nil {
			t.Fatal(err)
		}
		defer supervisor.Process.Kill()

		engines := map[int]int{}
		seen := func() bool {
			names, _ := filepath.Glob(filepath.Join(dir, "*.pid"))
			for _, name := range names {
				agent, _ := strconv.Atoi(strings.TrimSuffix(filepath.Base(name), ".pid"))
				data, _ := os.ReadFile(name)
				engine, _ := strconv.Atoi(string(data))
				if _, known := engines[agent]; !known {
					engines[agent] = engine
					t.Cleanup(func() {
						if process, err := os.FindProcess(engine); err == nil {
							_ = process.Kill()
						}
					})
				}
			}
			return true
		}
		eventually(t, "the agent starts", func() bool { return seen() && len(engines) == 1 })
		var first int
		for first = range engines {
		}
		process, err := os.FindProcess(first)
		if err != nil {
			t.Fatal(err)
		}
		if err := process.Kill(); err != nil {
			t.Fatal(err)
		}
		eventually(t, "it is started again", func() bool { return seen() && len(engines) == 2 })
		var second int
		for pid := range engines {
			if pid != first {
				second = pid
			}
		}
		if err := supervisor.Process.Kill(); err != nil {
			t.Fatal(err)
		}
		_ = supervisor.Wait()
		eventually(t, "the agent ends with its supervisor", func() bool { return !linkProcessAlive(second, self) })
		for agent, engine := range engines {
			if !linkProcessAlive(engine, self) {
				t.Fatalf("the session engine that agent %d started has ended", agent)
			}
		}
	})

	t.Run("[TC-PDAGENT-586] a second supervisor of the same agent does not start", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), supervisorPIDFile)
		release, err := lockSupervisor(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := lockSupervisor(path); err == nil {
			t.Fatal("two supervisors hold the same file")
		}
		if got := strings.TrimSpace(readText(t, path)); got != strconv.Itoa(os.Getpid()) {
			t.Fatalf("pid = %q", got)
		}
		release()
		again, err := lockSupervisor(path)
		if err != nil {
			t.Fatal(err)
		}
		again()
	})

	t.Run("[TC-PDAGENT-584] tells whether a program runs from a folder", func(t *testing.T) {
		self, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		if !processRunsFrom(filepath.Dir(self)) || processRunsFrom(t.TempDir()) {
			t.Fatal("wrong about this test's own program")
		}
	})
}

// TestSupervisorProcess is the supervisor of the test above, and nothing on its own.
func TestSupervisorProcess(t *testing.T) {
	dir := os.Getenv(standInEnv + "_DIR")
	if dir == "" {
		t.Skip("started by TestNativeSuperviseOnWindows")
	}
	t.Setenv(standInEnv, dir)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	start, err := agentStarter(superviseArgs{config: filepath.Join(dir, "agent.json"), exec: self, state: dir}, os.Stderr)
	if err != nil {
		t.Fatal(err)
	}
	superviseLoop(context.Background(), start, func() bool { return false }, time.Now, func(context.Context, time.Duration) {}, func(string) {})
}
