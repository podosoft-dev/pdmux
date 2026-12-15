package agent

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// countedCLI is printedCLI as an orderedTarget that counts its ordered looks.
type countedCLI struct {
	*printedCLI
	ordered int
}

func (c *countedCLI) lookOrdered(ctx context.Context) (dispatchLook, error) {
	c.ordered++
	return c.printedCLI.look(ctx)
}

// TestDispatchStartSightCost holds what reading the processes before the screen
// costs: one more read of the process table per look, so only a start that may
// answer a start question does it, and only until it has seen its CLI.
func TestDispatchStartSightCost(t *testing.T) {
	_, project := ownHome(t)

	t.Run("[TC-PDAGENT-355] only a start with the consent reads the processes first, until it sees its CLI", func(t *testing.T) {
		folder := project(t)
		command := []string{"$ cd -- " + folder + " && claude --dangerously-skip-permissions"}
		own := withCursor(trustQuestion(t, "cl-folder-trust", folder), 0)
		moved := withCursor(trustQuestion(t, "cl-folder-trust", folder), 1)
		cli := func() *countedCLI {
			return &countedCLI{printedCLI: &printedCLI{
				looks: []dispatchLook{
					screenOf("unknown", 600, 1, command),
					screenOf("waiting", 600, 1+len(own), command, own),
					screenOf("waiting", 600, 1+len(own), command, moved),
					screenOf("idle", 600, 0, []string{"❯ "}),
				},
				keyed: map[string]int{"down": 2, "enter": 3},
			}}
		}
		consented := cli()
		if result := startResult(t, quick(), consented, folder); result.Code != "ok" || consented.ordered != 1 {
			t.Errorf("a start with the consent: %d ordered looks, result %+v", consented.ordered, result)
		}
		plain := cli()
		seen, err := quick().start(context.Background(), plain, "claude", "haiku", "", "bypass", folder, startConsent{})
		if plain.ordered != 0 {
			t.Errorf("a start without the consent: %d ordered looks (%v, %s)", plain.ordered, err, seen.state())
		}
		prompt := cli()
		prompt.started = true
		prompt.at = 3
		if _, err := quick().send(context.Background(), prompt, "hello", true); prompt.ordered != 0 {
			t.Errorf("a prompt: %d ordered looks (%v)", prompt.ordered, err)
		}
	})

	t.Run("[TC-PDAGENT-355] a tmux look reads the process table as often as before, an ordered one once more", func(t *testing.T) {
		binary, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("tmux is required for this test")
		}
		root, err := os.MkdirTemp("/tmp", "pdmux-sight-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(root) })
		t.Setenv("TMUX", "")
		socket := filepath.Join(root, "s")
		wrapper := filepath.Join(root, "tmux")
		script := fmt.Sprintf("#!/bin/sh\nexec %q -S %q -f /dev/null \"$@\"\n", binary, socket)
		if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
		if output, err := exec.Command(wrapper, "new-session", "-d", "-s", "sight", "-x", "80", "-y", "10", "sh").CombinedOutput(); err != nil {
			t.Fatalf("tmux: %v %s", err, output)
		}
		idOut, err := exec.Command(wrapper, "display-message", "-p", "-t", "sight", "#{session_id}").Output()
		if err != nil {
			t.Fatal(err)
		}
		reads := 0
		counted := func() (activity.Table, bool) {
			reads++
			return activity.Snapshot()
		}
		target := tmuxDispatch{tmux: wrapper, observer: activity.NewObserver(activity.Options{Snapshot: counted}), snapshot: counted, id: strings.TrimSpace(string(idOut))}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		for name, look := range map[string]func(context.Context) (dispatchLook, error){"look": target.look, "ordered look": target.lookOrdered} {
			reads = 0
			if _, err := look(ctx); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			want := 2
			if name == "ordered look" {
				want = 3
			}
			if reads != want {
				t.Errorf("%s read the process table %d times, want %d", name, reads, want)
			}
		}
	})
}
