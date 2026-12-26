//go:build unix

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

	"github.com/podosoft-dev/pdmux/agent/internal/local"
)

// TestInletNextHelper is the helper that TestInletNext runs, a process of its own: its binary is
// replaced while its line is open, and then the agent restarts.
func TestInletNextHelper(t *testing.T) {
	binary := os.Getenv("INLET_NEXT")
	if binary == "" {
		t.Skip("run by TestInletNext")
	}
	h := newWaitHost(t)
	hookWaitExec = syscall.Exec
	opened := 0
	openInlet = func(_ context.Context, _ string, _ local.Inlet, each func(local.InletPrompt) error) (local.Response, error) {
		if opened++; opened > 1 {
			_, _ = os.Stdout.WriteString("opened again\n")
			return local.Response{Code: local.CodeOK}, errReaderGone
		}
		_ = each(local.InletPrompt{ID: "one", Text: "x"})
		if os.Getenv("INLET_NEXT_FILE") != "" {
			if err := os.Rename(os.Getenv("INLET_NEXT_FILE"), binary); err != nil {
				t.Fatal(err)
			}
		}
		_ = each(local.InletPrompt{ID: "two", Text: "x"})
		return local.Response{Code: local.CodeOK}, nil
	}
	Main(t.Context(), []string{"hook", "claude", "inlet"}, Deps{Stdin: os.Stdin, Stdout: os.Stdout, Stderr: os.Stderr, Env: h.env, Executable: binary})
}

func TestInletNext(t *testing.T) {
	t.Run("[TC-PDCOORD-345] once the agent restarts as another binary the helper goes on as it, in the same process, with every prompt passed on and its input and output open", func(t *testing.T) {
		const next = "#!/bin/sh\nread -r line\necho \"$$ $* $line\"\n"
		for name, c := range map[string]struct {
			replace bool
			mode    os.FileMode
			goesOn  bool
		}{
			"replaced":        {true, 0o755, true},
			"the same":        {false, 0o755, false},
			"not a program":   {true, 0o644, false},
			"cannot be begun": {true, 0o755, false},
		} {
			dir := t.TempDir()
			binary, other := filepath.Join(dir, "pdmux-agent"), filepath.Join(dir, "next")
			writeFileAt(t, binary, "#!/bin/sh\necho the old one\n", 0o755)
			script := next
			if !c.goesOn {
				script = "#!/no/such/program\n"
			}
			writeFileAt(t, other, script, c.mode)
			helper := exec.Command(os.Args[0], "-test.run", "^TestInletNextHelper$")
			helper.Env = append(os.Environ(), "INLET_NEXT="+binary)
			if c.replace {
				helper.Env = append(helper.Env, "INLET_NEXT_FILE="+other)
			}
			helper.Stdin = strings.NewReader("typed\n")
			var out strings.Builder
			helper.Stdout = &out
			if err := helper.Run(); err != nil {
				t.Errorf("%s: %v", name, err)
			}
			lines := strings.Split(out.String(), "\n")
			want := "opened again"
			if c.goesOn {
				want = strconv.Itoa(helper.Process.Pid) + " hook claude inlet typed"
			}
			if len(lines) < 3 || !strings.Contains(lines[0], `"one"`) || !strings.Contains(lines[1], `"two"`) || lines[2] != want {
				t.Errorf("%s: printed %q, want %q third", name, lines, want)
			}
		}
	})
}
