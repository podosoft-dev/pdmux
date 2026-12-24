package cli

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/state"
	"github.com/podosoft-dev/pdmux/agent/internal/update"
)

func TestNativeSupervise(t *testing.T) {
	t.Run("[TC-PDAGENT-586] starts the agent again after any end, waiting longer while it keeps ending", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		clock := time.Unix(1_700_000_000, 0)
		// How long each run lasts. The ninth settles and the twelfth replaces the program;
		// after both the wait starts over.
		runs := []time.Duration{0, 0, 0, 0, 0, 0, 0, 0, superviseSettled, 0, 0, 0, 0}
		var waits []time.Duration
		var said []string
		started := 0
		superviseLoop(ctx, func(context.Context) error {
			clock = clock.Add(runs[started])
			started++
			if started%2 == 0 {
				return errors.New("exit status 3")
			}
			return nil // what an update ends with
		}, func() bool { return started == 12 }, func() time.Time { return clock }, func(_ context.Context, wait time.Duration) {
			waits = append(waits, wait)
			if len(waits) == len(runs) {
				cancel()
			}
		}, func(line string) { said = append(said, line) })
		s := time.Second
		want := []time.Duration{2 * s, 4 * s, 8 * s, 16 * s, 32 * s, 60 * s, 60 * s, 60 * s, 2 * s, 4 * s, 8 * s, 2 * s, 4 * s}
		if !slices.Equal(waits, want) || started != len(runs) {
			t.Fatalf("started %d times, waits = %v, want %v", started, waits, want)
		}
		if !strings.Contains(said[1], "exit status 3") {
			t.Fatalf("said = %q", said)
		}
	})

	t.Run("[TC-PDAGENT-586] does not start it again once it is told to stop", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		started := 0
		superviseLoop(ctx, func(context.Context) error { started++; cancel(); return errors.New("killed") },
			func() bool { return false }, time.Now, func(context.Context, time.Duration) { t.Error("waited to start it again") }, func(string) {})
		if started != 1 {
			t.Fatalf("started %d times", started)
		}
	})

	t.Run("[TC-PDAGENT-586] a program that an update or a rollback put in place is another one", func(t *testing.T) {
		exe := filepath.Join(t.TempDir(), "agent.exe")
		writeFileAt(t, exe, "one", 0o755)
		replaced := programWatch(exe)
		writeFileAt(t, exe+".new", "one", 0o755)
		if err := os.Rename(exe+".new", exe); err != nil {
			t.Fatal(err)
		}
		if !replaced() || replaced() {
			t.Fatal("a replaced program has to be told once, also at the first call")
		}
	})

	t.Run("[TC-PDAGENT-590] the agent it starts knows that it is started again, and where its state is", func(t *testing.T) {
		env := superviseEnv([]string{"A=1"}, "/state")
		if !slices.Contains(env, update.EnvRestart+"="+update.RestartService) || !slices.Contains(env, state.EnvStateDir+"=/state") {
			t.Fatalf("env = %v", env)
		}
	})

	t.Run("[TC-PDAGENT-586] refuses arguments that the task does not give", func(t *testing.T) {
		root := t.TempDir()
		config, exe := filepath.Join(root, "agent.json"), filepath.Join(root, "agent.exe")
		if _, ok := parseSuperviseArgs([]string{"--config", config, "--exec", exe, "--state", root}); !ok {
			t.Fatal("refused what the task gives")
		}
		for _, argv := range [][]string{nil, {"--config"}, {"--config", config, "--exec", exe}, {"--config", "agent.json", "--exec", exe, "--state", root}, {"--token", "x", "--config", config, "--exec", exe, "--state", root}} {
			if _, ok := parseSuperviseArgs(argv); ok {
				t.Fatalf("took %q", argv)
			}
		}
	})

	t.Run("[TC-PDAGENT-588] a program that an interrupted install left without its name gets it back", func(t *testing.T) {
		for _, names := range [][]string{{".bak"}, {".old"}, {".old", ".bak"}} {
			exe := filepath.Join(t.TempDir(), "agent.exe")
			for _, name := range names {
				writeFileAt(t, exe+name, name, 0o755)
			}
			restoreMissing(exe)
			if got := readText(t, exe); got != names[0] {
				t.Fatalf("%v: installed %q", names, got)
			}
			writeFileAt(t, exe, "current", 0o755)
			restoreMissing(exe)
			if got := readText(t, exe); got != "current" {
				t.Fatalf("a program that is there was replaced by %q", got)
			}
		}
	})

	t.Run("[TC-PDAGENT-586] the log is set aside when it is full, and one old one is kept", func(t *testing.T) {
		dir := t.TempDir()
		output := &rotatingLog{path: filepath.Join(dir, superviseLogFile), max: 10}
		for _, line := range []string{"first--\n", "second-\n", "third--\n"} {
			if n, err := output.Write([]byte(line)); n != len(line) || err != nil {
				t.Fatalf("Write = %d, %v", n, err)
			}
		}
		if err := output.Close(); err != nil {
			t.Fatal(err)
		}
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) != 2 {
			t.Fatalf("files = %v, %v", entries, err)
		}
		if now, old := readText(t, output.path), readText(t, output.path+".1"); now != "third--\n" || old != "second-\n" {
			t.Fatalf("log = %q, before it = %q", now, old)
		}
	})
}
