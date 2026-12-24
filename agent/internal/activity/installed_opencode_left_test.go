package activity

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

type runFunc = func(context.Context, string, []string, sys.Options) sys.Result

// lookWith is the look an agent makes when it starts, on a host whose opencode is program; "" is
// a host without one.
func lookWith(ctx context.Context, home, stateDir, program string, run runFunc) protocol.AiPrograms {
	return FindInstalled(ctx, []Profile{{ID: "opencode", Commands: []string{"opencode"}}}, InstallOptions{
		Env:       []string{"HOME=" + home},
		StateDir:  stateDir,
		Run:       run,
		LoginPath: func(context.Context, string, []string) (string, bool) { return "", true },
		Pinned:    func(string) string { return program },
	})
}

// TestLookThatIsKilled is not a test. The ones below start it as an agent of its own, which
// looks and does not end by itself, so that it can be killed in the middle.
func TestLookThatIsKilled(t *testing.T) {
	stateDir := os.Getenv("PDMUX_TEST_LOOK_STATE")
	if stateDir == "" {
		t.Skip("started by the tests of the folders that an ended agent left")
	}
	// With no program named, the look stays at asking this binary for its version.
	program, run := os.Getenv("PDMUX_TEST_LOOK_PROGRAM"), runFunc(nil)
	if program == "" {
		program, run = os.Args[0], func(context.Context, string, []string, sys.Options) sys.Result {
			fmt.Println("looking")
			time.Sleep(time.Minute)
			return sys.Result{}
		}
	}
	lookWith(t.Context(), os.Getenv("PDMUX_TEST_LOOK_HOME"), stateDir, program, run)
}

// agentLooking is that agent, not yet started.
func agentLooking(home, stateDir, program string) *exec.Cmd {
	agent := exec.Command(os.Args[0], "-test.run=^TestLookThatIsKilled$")
	agent.Env = append(os.Environ(), "PDMUX_TEST_LOOK_STATE="+stateDir, "PDMUX_TEST_LOOK_HOME="+home, "PDMUX_TEST_LOOK_PROGRAM="+program)
	return agent
}

// startLook starts an agent and returns once it is in the middle of its look. kill ends it as
// the system would: nothing of its own runs after.
func startLook(t *testing.T, stateDir string) (kill func()) {
	t.Helper()
	agent := agentLooking(t.TempDir(), stateDir, "")
	out, err := agent.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := agent.Start(); err != nil {
		t.Fatal(err)
	}
	ended := false
	kill = func() {
		if !ended {
			ended = true
			_ = agent.Process.Kill()
			_ = agent.Wait()
		}
	}
	t.Cleanup(kill)
	for lines := bufio.NewScanner(out); lines.Scan(); {
		if lines.Text() == "looking" {
			return kill
		}
	}
	t.Fatal("the agent did not look")
	return kill
}

// lookFolders are the folders of looks in stateDir.
func lookFolders(stateDir string) []string {
	folders, _ := filepath.Glob(filepath.Join(stateDir, openCodeFolder+"*"))
	return folders
}

// leftFolder makes a look's folder of the given age with files in it, by name and text.
func leftFolder(t *testing.T, stateDir, name string, age time.Duration, files map[string]string) string {
	t.Helper()
	folder := filepath.Join(stateDir, name)
	if err := os.Mkdir(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	for file, text := range files {
		if err := os.WriteFile(filepath.Join(folder, file), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	when := time.Now().Add(-age)
	if err := os.Chtimes(folder, when, when); err != nil {
		t.Fatal(err)
	}
	return folder
}

func TestOpenCodeLeftFolders(t *testing.T) {
	// nextLook is the look of an agent that starts on this state folder, without opencode.
	nextLook := func(t *testing.T, stateDir string) {
		t.Helper()
		if found := lookWith(t.Context(), t.TempDir(), stateDir, "", nil); len(found.Programs) != 0 {
			t.Fatalf("found %v", found.Programs)
		}
	}

	t.Run("[TC-PDAGENT-594] the folders of five killed agents all go at the next start's look", func(t *testing.T) {
		stateDir := t.TempDir()
		var kills []func()
		for range 5 {
			kills = append(kills, startLook(t, stateDir))
		}
		for _, kill := range kills {
			kill()
		}
		if left := lookFolders(stateDir); len(left) != 5 {
			t.Fatalf("five killed agents left %v", left)
		}
		nextLook(t, stateDir)
		if left := lookFolders(stateDir); len(left) != 0 {
			t.Fatalf("there are still %v", left)
		}
	})

	t.Run("[TC-PDAGENT-595] they go on a host that has no opencode any more", func(t *testing.T) {
		stateDir := t.TempDir()
		startLook(t, stateDir)()
		leftFolder(t, stateDir, openCodeFolder+"1", 2*time.Hour, nil)
		nextLook(t, stateDir)
		if left := lookFolders(stateDir); len(left) != 0 {
			t.Fatalf("there are still %v", left)
		}
	})

	t.Run("[TC-PDAGENT-596] the folder a live agent looks with stays, however old", func(t *testing.T) {
		stateDir := t.TempDir()
		kill := startLook(t, stateDir)
		used := lookFolders(stateDir)
		if len(used) != 1 {
			t.Fatalf("there are %v", used)
		}
		old := time.Now().Add(-2 * time.Hour)
		if err := os.Chtimes(used[0], old, old); err != nil {
			t.Fatal(err)
		}
		nextLook(t, stateDir)
		if left := lookFolders(stateDir); len(left) != 1 {
			t.Fatalf("a folder in use went: %v", left)
		}
		kill()
		nextLook(t, stateDir)
		if left := lookFolders(stateDir); len(left) != 0 {
			t.Fatalf("there are still %v", left)
		}
	})

	t.Run("[TC-PDAGENT-598] a folder that does not say who uses it goes after an hour, not before", func(t *testing.T) {
		stateDir := t.TempDir()
		// As an older agent made them, and as one ended before it had taken the lock.
		leftFolder(t, stateDir, openCodeFolder+"1", 61*time.Minute, nil)
		leftFolder(t, stateDir, openCodeFolder+"2", 61*time.Minute, map[string]string{openCodeLockName: ""})
		young := []string{
			leftFolder(t, stateDir, openCodeFolder+"3", 59*time.Minute, nil),
			leftFolder(t, stateDir, openCodeFolder+"4", 59*time.Minute, map[string]string{openCodeLockName: ""}),
		}
		nextLook(t, stateDir)
		if left := lookFolders(stateDir); len(left) != 2 || left[0] != young[0] || left[1] != young[1] {
			t.Fatalf("there are %v", left)
		}
	})
}
