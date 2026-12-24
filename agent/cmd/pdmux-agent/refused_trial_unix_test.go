//go:build linux || darwin

package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/update"
)

// The real new binary, started again and again as a service manager does it, on a machine whose
// user file names a server. A script stands for the old binary.
func TestRefusedTrialBinary(t *testing.T) {
	directory := t.TempDir()
	binary := buildAgent(t, directory)
	said, err := exec.Command(binary, "--version").Output()
	if err != nil {
		t.Fatal(err)
	}
	version := strings.TrimSpace(string(said))
	var dials atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		dials.Add(1)
		http.Error(w, "not this one", http.StatusUnauthorized)
	}))
	defer server.Close()

	home, empty := filepath.Join(directory, "home"), filepath.Join(directory, "path")
	user := filepath.Join(home, ".config", "pdmux", "agent.json")
	for _, path := range []string{filepath.Dir(user), empty} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// ⚠ WRITTEN BEFORE ANYTHING RUNS, as in TestNamedConfigBinary: never the machine's own.
	document := `{"server":"` + server.URL + `","token":"the-host","hooks":false,"serviceRepair":false,"dispatch":false}`
	if err := os.WriteFile(user, []byte(document), 0o600); err != nil {
		t.Fatal(err)
	}
	missing, broken := filepath.Join(directory, "no.json"), filepath.Join(directory, "broken.json")
	if err := os.WriteFile(broken, []byte("{oops"), 0o600); err != nil {
		t.Fatal(err)
	}

	// host is the binary installed for a service that gives named, by its flag or its variable.
	type host struct {
		exe, state, ran string
		argv, env       []string
	}
	installed := func(t *testing.T, named string, byFlag bool) host {
		t.Helper()
		root := t.TempDir()
		h := host{exe: filepath.Join(root, "pdmux-agent"), state: filepath.Join(root, "state"), ran: filepath.Join(root, "ran"), argv: []string{"run"}}
		if err := os.Link(binary, h.exe); err != nil {
			t.Fatal(err)
		}
		old := "#!/bin/sh\necho \"$*\" > '" + h.ran + "'\n"
		if err := os.WriteFile(h.exe+".bak", []byte(old), 0o755); err != nil {
			t.Fatal(err)
		}
		h.env = []string{"HOME=" + home, "PATH=" + empty, "SHELL=/bin/sh", "TMUX_TMPDIR=" + root,
			"PDMUX_STATE_DIR=" + h.state, update.EnvRestart + "=" + update.RestartService}
		if byFlag {
			h.argv = append(h.argv, "--config", named)
		} else {
			h.env = append(h.env, "PDMUX_CONFIG="+named)
		}
		return h
	}
	// restarts is what a service manager does: whatever the exit, the same command again.
	restarts := func(t *testing.T, h host, times int) (codes []int, output string) {
		t.Helper()
		for range times {
			command := exec.Command(h.exe, h.argv...)
			command.Env = h.env
			out, _ := command.CombinedOutput()
			codes, output = append(codes, command.ProcessState.ExitCode()), output+string(out)
			if _, err := os.Stat(h.ran); err == nil {
				break
			}
		}
		return codes, output
	}

	t.Run("[TC-PDAGENT-622] a service whose config the new build refuses gets its old binary back", func(t *testing.T) {
		for _, named := range []string{missing, broken} {
			for _, byFlag := range []bool{true, false} {
				h := installed(t, named, byFlag)
				marker, err := json.Marshal(update.Pending{
					CommandID: "6f1a4c2e-8b3d-4a5f-9c7e-1d2b3a4c5d6e", TargetVersion: version, PreviousVersion: "0.1.0",
					ExePath: h.exe, BackupPath: h.exe + ".bak", DeadlineUnix: time.Now().Add(time.Hour).Unix(),
				})
				if err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Join(h.state, "update"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(h.state, "update", "pending.json"), marker, 0o600); err != nil {
					t.Fatal(err)
				}
				codes, output := restarts(t, h, 10)
				// Three refusals, the one that goes back, and the old binary.
				if !slices.Equal(codes, []int{2, 2, 2, 0, 0}) {
					t.Fatalf("%s byFlag=%v: exits %v\n%s", named, byFlag, codes, output)
				}
				if n := strings.Count(output, "Refusing to start without the config file that was named"); n != 4 {
					t.Fatalf("refused %d times in the log:\n%s", n, output)
				}
				if ran, _ := os.ReadFile(h.ran); strings.TrimSpace(string(ran)) != strings.Join(h.argv, " ") {
					t.Fatalf("the old binary was started with %q, want %q", ran, h.argv)
				}
				report, _ := os.ReadFile(filepath.Join(h.state, "update", "report.json"))
				if !strings.Contains(string(report), update.CodeProbationAttempts) || !strings.Contains(string(report), named) {
					t.Fatalf("left to report: %s", report)
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-622] without an update on trial every start is refused and nothing goes back", func(t *testing.T) {
		h := installed(t, missing, true)
		codes, output := restarts(t, h, 6)
		if !slices.Equal(codes, []int{2, 2, 2, 2, 2, 2}) {
			t.Fatalf("exits %v\n%s", codes, output)
		}
	})

	// verified is the check of an update by a service that was started with argv: the script is
	// the old agent, which passes the file it read and its own environment.
	verified := func(t *testing.T, env []string, argv ...string) (string, int32) {
		t.Helper()
		old := filepath.Join(t.TempDir(), "old-agent")
		url, err := update.VerifyURL("ws" + strings.TrimPrefix(server.URL, "http") + "/agent/ws")
		if err != nil {
			t.Fatal(err)
		}
		script := "#!/bin/sh\n'" + binary + "' verify --server '" + url + "' --config '" + user + "'\ncode=$?\nexit $code\n"
		if err := os.WriteFile(old, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		before := dials.Load()
		command := exec.Command(old, argv...)
		command.Env = append([]string{"HOME=" + home, "PATH=" + empty, "PDMUX_STATE_DIR=" + t.TempDir(), "PDMUX_TOKEN=the-host"}, env...)
		output, _ := command.CombinedOutput()
		return string(output), dials.Load() - before
	}

	t.Run("[TC-PDAGENT-622] the update is refused before it when the service names a file that is not usable", func(t *testing.T) {
		if output, n := verified(t, nil, "run", "--config", missing); n != 0 || !strings.Contains(output, "--config names a file it cannot use") || !strings.Contains(output, missing) {
			t.Fatalf("dialled %d times: %s", n, output)
		}
		if output, n := verified(t, []string{"PDMUX_CONFIG=" + missing}, "run"); n != 0 || !strings.Contains(output, "PDMUX_CONFIG names a file it cannot use") {
			t.Fatalf("dialled %d times: %s", n, output)
		}
	})

	t.Run("[TC-PDAGENT-623] a stale PDMUX_CONFIG beside the service's --config does not stop the update", func(t *testing.T) {
		// The server turns it away, which is as far as this needs to go.
		if output, n := verified(t, []string{"PDMUX_CONFIG=" + missing}, "run", "--config", user); n != 1 {
			t.Fatalf("dialled %d times: %s", n, output)
		}
	})
}
