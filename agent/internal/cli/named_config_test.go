package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/update"
)

// The values of the agent the machine already has. None of them may turn up after a named
// file failed: that is where going on to the default files led.
const (
	firstServer = "first.example"
	firstToken  = "first-token-value"
	firstName   = "first-agent-name"
	goodConfig  = `{"server":"https://named.example","token":"` + commandToken + `"}`
)

// takenMachine is a harness on a machine which already has an agent: the user's file is a
// whole configuration. A spec that starts or dials anything says so itself.
func takenMachine(t *testing.T) *harness {
	t.Helper()
	h := newHarness(t)
	// The session commands find their engine under the state directory: never this machine's.
	t.Setenv("PDMUX_STATE_DIR", filepath.Join(h.home, "state"))
	writeFileAt(t, config.UserConfigPath(h.home),
		`{"server":"https://`+firstServer+`","token":"`+firstToken+`","hostname":"`+firstName+`"}`, 0o600)
	h.deps.Daemon = func(_ context.Context, cfg DaemonConfig) error {
		t.Errorf("the daemon was started against %s", cfg.URL)
		return nil
	}
	h.deps.Probe = func(_ context.Context, url, _ string) ProbeResult {
		t.Errorf("dialled %s", url)
		return ProbeResult{OK: true, Detail: "welcomed"}
	}
	return h
}

func (h *harness) output() string { return h.stdout.String() + h.stderr.String() }

// wantRefusal is exit 2 with the path, and nothing of the other agent's.
func wantRefusal(t *testing.T, h *harness, code int, path string) {
	t.Helper()
	if code != exitRefused {
		t.Fatalf("exit = %d, want %d:\n%s", code, exitRefused, h.output())
	}
	if !strings.Contains(h.stderr.String(), path) {
		t.Fatalf("does not name %s:\n%s", path, h.stderr.String())
	}
	for _, theirs := range []string{firstServer, firstToken, commandToken} {
		if strings.Contains(h.output(), theirs) {
			t.Fatalf("prints %q:\n%s", theirs, h.output())
		}
	}
}

func TestNamedConfigRun(t *testing.T) {
	t.Run("[TC-PDAGENT-610] run refuses a missing --config on a machine that has another config", func(t *testing.T) {
		h := takenMachine(t)
		missing := filepath.Join(h.home, "no.json")
		wantRefusal(t, h, h.run("run", "--config", missing), missing)
	})

	t.Run("[TC-PDAGENT-608] run refuses a missing PDMUX_CONFIG, whatever else the environment gives", func(t *testing.T) {
		h := takenMachine(t)
		missing := filepath.Join(h.home, "no.json")
		h.deps.Env["PDMUX_CONFIG"] = missing
		h.deps.Env["PDMUX_SERVER"] = "https://env.example"
		h.deps.Env["PDMUX_TOKEN"] = commandToken
		wantRefusal(t, h, h.run("run"), missing)
	})

	t.Run("[TC-PDAGENT-609] run refuses a named file that cannot be read or is not an object", func(t *testing.T) {
		h := takenMachine(t)
		folder := filepath.Join(h.home, "folder.json")
		if err := os.Mkdir(folder, 0o755); err != nil {
			t.Fatal(err)
		}
		broken := filepath.Join(h.home, "broken.json")
		writeFileAt(t, broken, "{oops", 0o600)
		list := filepath.Join(h.home, "list.json")
		writeFileAt(t, list, `["a list"]`, 0o600)
		for _, path := range []string{folder, broken, list} {
			h.stderr.Reset()
			wantRefusal(t, h, h.run("run", "--config", path), path)
		}
	})

	t.Run("[TC-PDAGENT-611] a readable --config starts beside a missing PDMUX_CONFIG, not the reverse", func(t *testing.T) {
		h := takenMachine(t)
		named, missing := filepath.Join(h.home, "named.json"), filepath.Join(h.home, "no.json")
		writeFileAt(t, named, goodConfig, 0o600)

		h.deps.Env["PDMUX_CONFIG"] = named
		wantRefusal(t, h, h.run("run", "--config", missing), missing)

		var started []string
		h.deps.Env["PDMUX_CONFIG"] = missing
		h.deps.Daemon = func(_ context.Context, cfg DaemonConfig) error {
			started = append(started, cfg.ConfigPath+" "+cfg.URL)
			return nil
		}
		h.stderr.Reset()
		if code := h.run("run", "--config", named); code != exitOK {
			t.Fatalf("exit = %d: %s", code, h.stderr.String())
		}
		if len(started) != 1 || started[0] != named+" wss://named.example/agent/ws" {
			t.Fatalf("started %v", started)
		}
	})
}

func TestRefusedStartOnTrial(t *testing.T) {
	t.Run("[TC-PDAGENT-622] every refusal for the config is told, and exits 0 only when the old binary is back", func(t *testing.T) {
		for name, text := range map[string]string{
			"broken":        "{oops",
			"no token":      `{"server":"https://named.example"}`,
			"a bad address": `{"server":"ftp://named.example","token":"` + commandToken + `"}`,
		} {
			for back, want := range map[bool]int{false: exitRefused, true: exitOK} {
				h := takenMachine(t)
				path := filepath.Join(h.home, "named.json")
				writeFileAt(t, path, text, 0o600)
				var told []string
				h.deps.Refused = func(reason string, _ *log.Logger) bool {
					told = append(told, reason)
					return back
				}
				if code := h.run("run", "--config", path); code != want {
					t.Fatalf("%s, back=%v: exit = %d, want %d", name, back, code, want)
				}
				if len(told) != 1 || told[0] == "" || strings.Contains(told[0], commandToken) {
					t.Fatalf("%s: told %q", name, told)
				}
				if !strings.Contains(h.stderr.String(), "Refusing to start") {
					t.Fatalf("%s: does not say why:\n%s", name, h.stderr.String())
				}
			}
		}
	})

	// The loop is the Windows supervisor's own. launchd's KeepAlive (TC-PDAGENT-619) starts it
	// again in the same way: whatever the exit was.
	t.Run("[TC-PDAGENT-622] the supervisor and launchd end up with the old binary", func(t *testing.T) {
		for _, goos := range []string{"windows", "darwin"} {
			h := takenMachine(t)
			missing, state := filepath.Join(h.home, "no.json"), filepath.Join(h.home, "state")
			exe := filepath.Join(h.home, "installed", "pdmux-agent")
			writeFileAt(t, exe, "new", 0o755)
			writeFileAt(t, exe+".bak", "old", 0o755)
			marker, err := json.Marshal(update.Pending{CommandID: "c", TargetVersion: AgentVersion, PreviousVersion: "0.1.0",
				ExePath: exe, BackupPath: exe + ".bak", DeadlineUnix: time.Now().Add(time.Hour).Unix()})
			if err != nil {
				t.Fatal(err)
			}
			writeFileAt(t, filepath.Join(state, "update", "pending.json"), string(marker), 0o600)
			h.deps.Refused = func(reason string, logger *log.Logger) bool {
				return update.New(update.Options{ExePath: exe, StateDir: state, Version: AgentVersion, GOOS: goos,
					Env: map[string]string{update.EnvRestart: update.RestartService}, Logger: logger}).Refused(reason)
			}

			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var codes []int
			var waits []time.Duration
			old := false
			superviseLoop(ctx, func(context.Context) error {
				if text, _ := os.ReadFile(exe); string(text) == "old" || len(codes) > 9 {
					old = string(text) == "old"
					cancel()
					return nil
				}
				codes = append(codes, h.run("run", "--config", missing))
				return nil
			}, programWatch(exe), time.Now, func(_ context.Context, wait time.Duration) { waits = append(waits, wait) }, func(string) {})
			if !old || !slices.Equal(codes, []int{exitRefused, exitRefused, exitRefused, exitOK}) {
				t.Fatalf("%s: old=%v, exits %v\n%s", goos, old, codes, h.stderr.String())
			}
			// The old one is not made to wait for what the new one did.
			if waits[3] != superviseFirstWait {
				t.Fatalf("%s: waited %v", goos, waits)
			}
		}
	})
}

func TestNamedConfigVerify(t *testing.T) {
	oneLine := func(t *testing.T, h *harness) {
		t.Helper()
		if first, rest, _ := strings.Cut(h.stderr.String(), "\n"); rest != "" || first == "" {
			t.Fatalf("an updating agent passes on one line, this is:\n%s", h.stderr.String())
		}
	}
	// updating runs verify as an agent that updates does (`execVerify`): the address carries the
	// mark, and --config is the file that agent read.
	updating := func(t *testing.T, h *harness, path string) int {
		t.Helper()
		url, err := update.VerifyURL("wss://named.example/agent/ws")
		if err != nil {
			t.Fatal(err)
		}
		h.deps.Env["PDMUX_TOKEN"] = commandToken
		return h.run("verify", "--server", url, "--config", path)
	}
	welcomed := func(dials *int) func(context.Context, string, string) ProbeResult {
		return func(context.Context, string, string) ProbeResult {
			*dials++
			return ProbeResult{OK: true, Detail: "welcomed"}
		}
	}
	// startedWith is the command line of the agent that is updating.
	startedWith := func(argv ...string) func() []string {
		return func() []string { return append([]string{"/opt/pdmux/bin/pdmux-agent"}, argv...) }
	}
	// A guard that does nothing: the real one reads the cgroup these specs run in.
	noGuard := func(bool) *ServiceRepair {
		guard := NewServiceRepair(true, AgentVersion, log.Silent())
		guard.host.goos = "darwin"
		return guard
	}

	t.Run("[TC-PDAGENT-613] verify refuses a named file it cannot read before it dials", func(t *testing.T) {
		for _, byFlag := range []bool{true, false} {
			h := takenMachine(t)
			missing := filepath.Join(h.home, "no.json")
			argv := []string{"verify"}
			if byFlag {
				argv = append(argv, "--config", missing)
			} else {
				h.deps.Env["PDMUX_CONFIG"] = missing
			}
			wantRefusal(t, h, h.run(argv...), missing)
			oneLine(t, h)
		}
	})

	t.Run("[TC-PDAGENT-614] an update is refused when the service names a file that is not usable", func(t *testing.T) {
		for _, text := range []string{"", "{oops"} {
			h := takenMachine(t)
			h.deps.UpdateGuard = noGuard
			read, service := filepath.Join(h.home, "read.json"), filepath.Join(h.home, "service.json")
			writeFileAt(t, read, goodConfig, 0o600)
			if text != "" {
				writeFileAt(t, service, text, 0o600)
			}
			h.deps.ParentArgs = startedWith("run")
			h.deps.Env["PDMUX_CONFIG"] = service
			wantRefusal(t, h, updating(t, h, read), service)
			oneLine(t, h)
		}
	})

	t.Run("[TC-PDAGENT-622] an update is refused when the service's --config is not usable", func(t *testing.T) {
		for _, form := range []func(string) []string{
			func(path string) []string { return []string{"run", "--config", path} },
			func(path string) []string { return []string{"--config=" + path, "run"} },
		} {
			h := takenMachine(t)
			h.deps.UpdateGuard = noGuard
			read, missing := filepath.Join(h.home, "read.json"), filepath.Join(h.home, "no.json")
			writeFileAt(t, read, goodConfig, 0o600)
			// It is the flag that counts, also beside a good PDMUX_CONFIG.
			h.deps.Env["PDMUX_CONFIG"] = read
			h.deps.ParentArgs = startedWith(form(missing)...)
			wantRefusal(t, h, updating(t, h, read), missing)
			oneLine(t, h)
		}
	})

	t.Run("[TC-PDAGENT-623] a stale PDMUX_CONFIG stops no update of a service that starts without it", func(t *testing.T) {
		h := takenMachine(t)
		h.deps.UpdateGuard = noGuard
		dials := 0
		h.deps.Probe = welcomed(&dials)
		read := filepath.Join(h.home, "read.json")
		writeFileAt(t, read, goodConfig, 0o600)
		h.deps.Env["PDMUX_CONFIG"] = filepath.Join(h.home, "no.json")
		for name, parent := range map[string]func() []string{
			"a good --config beside it": startedWith("run", "--config", read),
			// Nothing is known of how the service starts there, so nothing is said of it.
			"a command line that cannot be read": func() []string { return nil },
			"a parent that is no agent":          startedWith("-c", "something"),
		} {
			h.stderr.Reset()
			h.deps.ParentArgs = parent
			if code := updating(t, h, read); code != exitOK {
				t.Fatalf("%s: exit = %d: %s", name, code, h.stderr.String())
			}
		}
		if dials != 3 {
			t.Fatalf("dialled %d times", dials)
		}
	})

	t.Run("[TC-PDAGENT-615] an update passes with a usable or no PDMUX_CONFIG, and so does a hand run", func(t *testing.T) {
		h := takenMachine(t)
		h.deps.UpdateGuard = noGuard
		dials := 0
		h.deps.Probe = welcomed(&dials)
		read := filepath.Join(h.home, "read.json")
		writeFileAt(t, read, goodConfig, 0o600)
		h.deps.ParentArgs = startedWith("run")
		for _, service := range []string{"", read} {
			h.deps.Env["PDMUX_CONFIG"] = service
			if code := updating(t, h, read); code != exitOK {
				t.Fatalf("PDMUX_CONFIG=%q: exit = %d: %s", service, code, h.stderr.String())
			}
		}
		// By hand, --config is all that counts.
		h.deps.Env["PDMUX_CONFIG"] = filepath.Join(h.home, "no.json")
		if code := h.run("verify", "--config", read); code != exitOK {
			t.Fatalf("exit = %d: %s", code, h.stderr.String())
		}
		if dials != 3 {
			t.Fatalf("dialled %d times", dials)
		}
	})
}

func TestNamedConfigOtherCommands(t *testing.T) {
	t.Run("[TC-PDAGENT-616] doctor fails on the named file and tries no other file's credential", func(t *testing.T) {
		for _, byFlag := range []bool{true, false} {
			h := takenMachine(t)
			missing := filepath.Join(h.home, "no.json")
			argv := []string{"doctor"}
			if byFlag {
				argv = append(argv, "--config", missing)
			} else {
				h.deps.Env["PDMUX_CONFIG"] = missing
			}
			if code := h.run(argv...); code != exitFailed {
				t.Fatalf("exit = %d:\n%s", code, h.output())
			}
			failed := false
			for _, line := range strings.Split(h.stdout.String(), "\n") {
				failed = failed || strings.Contains(line, "config file") && strings.Contains(line, missing)
			}
			if !failed || strings.Contains(h.output(), firstServer) {
				t.Fatalf("report:\n%s", h.output())
			}
		}
	})

	t.Run("[TC-PDAGENT-617] session commands refuse instead of using another config's engine", func(t *testing.T) {
		h := takenMachine(t)
		missing := filepath.Join(h.home, "no.json")
		commands := [][]string{{"list"}, {"root"}, {"history", "work"}, {"terminate", "work"}, {"state", "work"}, {"send", "work"}}
		for _, command := range commands {
			for _, byFlag := range []bool{true, false} {
				argv := append([]string{"session"}, command...)
				if byFlag {
					delete(h.deps.Env, "PDMUX_CONFIG")
					argv = append(argv, "--config", missing)
				} else {
					h.deps.Env["PDMUX_CONFIG"] = missing
				}
				h.deps.Stdin = strings.NewReader("hello")
				h.stdout.Reset()
				h.stderr.Reset()
				wantRefusal(t, h, h.run(argv...), missing)
				if h.stdout.Len() != 0 {
					t.Fatalf("%v printed %q", argv, h.stdout.String())
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-618] install goes on past a missing named file and borrows nothing", func(t *testing.T) {
		for _, byFlag := range []bool{true, false} {
			h := takenMachine(t)
			missing := filepath.Join(h.home, "no.json")
			argv := []string{"install", "--server", "https://named.example", "--user", "--instance", "spare"}
			if byFlag {
				argv = append(argv, "--config", missing)
			} else {
				h.deps.Env["PDMUX_CONFIG"] = missing
			}
			// Without a token of its own it is refused: the other agent's is not taken.
			if code := h.run(argv...); code != exitRefused {
				t.Fatalf("exit = %d:\n%s", code, h.output())
			}
			h.stderr.Reset()
			if code := h.run(append(argv, "--token", commandToken)...); code != exitOK {
				t.Fatalf("exit = %d:\n%s", code, h.output())
			}
			if !strings.Contains(h.stderr.String(), missing) {
				t.Fatalf("does not name %s:\n%s", missing, h.stderr.String())
			}
			written, err := os.ReadFile(ConfigPathFor(InstallInput{Home: h.home, User: true, Instance: "spare"}))
			if err != nil {
				t.Fatal(err)
			}
			var values map[string]any
			if err := json.Unmarshal(written, &values); err != nil {
				t.Fatal(err)
			}
			if values["server"] != "https://named.example" || values["token"] != commandToken || values["hostname"] == firstName {
				t.Fatalf("wrote %s", written)
			}
		}
	})

	t.Run("[TC-PDAGENT-619] the path an installed service gives starts it, and again once it is back", func(t *testing.T) {
		for _, goos := range []string{"linux", "darwin"} {
			h := takenMachine(t)
			h.deps.GOOS = goos
			if code := h.run("install", "--server", "https://named.example", "--token", commandToken,
				"--user", "--instance", "spare"); code != exitOK {
				t.Fatalf("%s: exit = %d:\n%s", goos, code, h.output())
			}
			input := InstallInput{Home: h.home, User: true, Instance: "spare", GOOS: goos}
			unit, err := os.ReadFile(UnitPathFor(input))
			if err != nil {
				t.Fatal(err)
			}
			before, after := "Environment=PDMUX_CONFIG=", "\n"
			// What has it started again after a refusal, however long the file stays away.
			restarts := []string{"\nRestart=always\n", "\nStartLimitIntervalSec=0\n"}
			if goos == "darwin" {
				before, after = "<key>PDMUX_CONFIG</key>\n    <string>", "</string>"
				restarts = []string{"<key>KeepAlive</key>\n  <true/>"}
			}
			for _, line := range restarts {
				if !strings.Contains(string(unit), line) {
					t.Fatalf("%s: no %q in\n%s", goos, line, unit)
				}
			}
			if strings.Contains(string(unit), "RestartPreventExitStatus") {
				t.Fatalf("a refusal must be restarted:\n%s", unit)
			}
			_, rest, found := strings.Cut(string(unit), before)
			path, _, _ := strings.Cut(rest, after)
			if !found || path != ConfigPathFor(input) {
				t.Fatalf("%s: the service gives %q, want %q", goos, path, ConfigPathFor(input))
			}

			h.deps.Env["PDMUX_CONFIG"] = path
			started := 0
			h.deps.Daemon = func(_ context.Context, cfg DaemonConfig) error {
				if cfg.ConfigPath != path {
					t.Errorf("read %s", cfg.ConfigPath)
				}
				started++
				return nil
			}
			run := func(want int) {
				h.stderr.Reset()
				if code := h.run("run"); code != want {
					t.Fatalf("%s: exit = %d, want %d: %s", goos, code, want, h.stderr.String())
				}
			}
			run(exitOK)
			if err := os.Rename(path, path+".away"); err != nil {
				t.Fatal(err)
			}
			run(exitRefused)
			if err := os.Rename(path+".away", path); err != nil {
				t.Fatal(err)
			}
			run(exitOK)
			if started != 2 {
				t.Fatalf("%s: started %d times", goos, started)
			}
		}
	})
}
