package term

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

// TestMain names each test as it starts when it runs in CI, so a log of a process
// that froze says where. internal/session/main_test.go has the same one and says why.
func TestMain(m *testing.M) {
	flag.Parse()
	// `go test -json` has set its own value, and so has an explicit -v.
	if verbose := flag.Lookup("test.v"); os.Getenv("CI") != "" && verbose.Value.String() == "false" {
		_ = verbose.Value.Set("true")
	}
	os.Exit(m.Run())
}

const frozenTest = "PDMUX_FROZEN_TEST"

func TestNativeFrozenTest(t *testing.T) {
	if os.Getenv(frozenTest) != "" {
		t.Run("stands still", func(*testing.T) {
			fmt.Println("standing still")
			_, _ = io.Copy(io.Discard, os.Stdin)
		})
		return
	}
	t.Run("[TC-PDTERM-260] a test killed in CI has named the subtest it stood in", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestNativeFrozenTest$")
		command.Env = append(os.Environ(), frozenTest+"=1", "CI=true")
		if _, err := command.StdinPipe(); err != nil {
			t.Fatal(err)
		}
		stdout, err := command.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
		var output strings.Builder
		for lines := bufio.NewScanner(stdout); lines.Scan(); {
			output.WriteString(lines.Text() + "\n")
			if lines.Text() == "standing still" {
				_ = command.Process.Kill()
			}
		}
		_ = command.Wait()
		if !strings.Contains(output.String(), "=== RUN   TestNativeFrozenTest/stands_still\nstanding still\n") {
			t.Fatalf("the killed test is not named: %q", output.String())
		}
	})
}

func TestNativePriorityDenied(t *testing.T) {
	if os.Getenv("PDMUX_PRIORITY_CHILD") == "1" {
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		fmt.Println("received-" + strings.TrimSpace(line))
		return
	}
	t.Run("[TC-PDAGENT-628] a refused scheduling hint leaves one usable terminal", func(t *testing.T) {
		calls := 0
		p, err := spawnWithPriority(Spec{File: os.Args[0], Args: []string{"-test.run=^TestNativePriorityDenied$"}, Env: append(os.Environ(), "PDMUX_PRIORITY_CHILD=1"), Cols: 80, Rows: 24}, func(pid int) error { calls++; return os.ErrPermission })
		if err != nil {
			t.Fatal(err)
		}
		defer p.Kill()
		if err := p.Write("probe\r\n"); err != nil {
			t.Fatal(err)
		}
		var out strings.Builder
		timeout := time.After(ptyTimeout)
		for {
			select {
			case b, ok := <-p.Output():
				if !ok {
					if calls != 1 || !strings.Contains(out.String(), "received-probe") {
						t.Fatalf("calls %d, output %q", calls, out.String())
					}
					return
				}
				out.Write(b)
			case <-timeout:
				t.Fatal("no reply")
			}
		}
	})
}
