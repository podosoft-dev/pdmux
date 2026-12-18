package session_test

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// TestMain names each test as it starts when it runs in CI. `go test` without -v
// keeps that to itself, and a test process that froze was killed before it could
// print Go's own timeout panic, so the log of a Windows run said only "ran too
// long". A passing `go test` over several packages still prints one line each.
// internal/term has the same one: only a _test.go file may hold it, and those
// cannot be shared between packages.
func TestMain(m *testing.M) {
	flag.Parse()
	// `go test -json` has set its own value, and so has an explicit -v.
	if verbose := flag.Lookup("test.v"); os.Getenv("CI") != "" && verbose.Value.String() == "false" {
		_ = verbose.Value.Set("true")
	}
	os.Exit(m.Run())
}

const frozenTest = "PDMUX_FROZEN_TEST"

// frozen is this test binary standing still inside a subtest until it is killed.
// It also ends when its stdin closes, so it cannot outlive the test that started it.
func frozen(ctx context.Context, t *testing.T, ci string, args ...string) (*exec.Cmd, io.Reader) {
	t.Helper()
	command := exec.CommandContext(ctx, os.Args[0], append([]string{"-test.run=^TestNativeFrozenTest$"}, args...)...)
	command.Env = append(os.Environ(), frozenTest+"=1", "CI="+ci)
	if _, err := command.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	output, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	return command, output
}

func TestNativeFrozenTest(t *testing.T) {
	if os.Getenv(frozenTest) != "" {
		t.Run("stands still", func(*testing.T) {
			fmt.Println("standing still")
			_, _ = io.Copy(io.Discard, os.Stdin)
		})
		return
	}
	const name = "=== RUN   TestNativeFrozenTest/stands_still\n"
	// killed is what the standing test had written when it was killed.
	killed := func(t *testing.T, ci string, args ...string) string {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		command, stdout := frozen(ctx, t, ci, args...)
		var output strings.Builder
		for lines := bufio.NewScanner(stdout); lines.Scan(); {
			output.WriteString(lines.Text() + "\n")
			if lines.Text() == "standing still" {
				_ = command.Process.Kill()
			}
		}
		_ = command.Wait()
		if !strings.Contains(output.String(), "standing still\n") {
			t.Fatalf("the test never stood still: %q", output.String())
		}
		return output.String()
	}
	t.Run("[TC-PDTERM-260] a test killed in CI has named the subtest it stood in", func(t *testing.T) {
		if got := killed(t, "true"); !strings.Contains(got, name) {
			t.Fatalf("the killed test is not named: %q", got)
		}
	})
	t.Run("[TC-PDTERM-261] names are added in CI only, and a chosen format is kept", func(t *testing.T) {
		if got := killed(t, ""); strings.Contains(got, name) {
			t.Fatalf("named outside CI: %q", got)
		}
		if got := killed(t, "", "-test.v=true"); !strings.Contains(got, name) {
			t.Fatalf("an explicit -v was dropped: %q", got)
		}
		// What `go test -json` passes: each line of the framework starts with a ^V.
		if got := killed(t, "true", "-test.v=test2json"); !strings.Contains(got, "\x16"+name) {
			t.Fatalf("the format of go test -json was replaced: %q", got)
		}
	})
}
