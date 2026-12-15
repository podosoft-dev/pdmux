//go:build linux

package agent

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestTmuxKeys(t *testing.T) {
	t.Run("[TC-PDAUTO-030] tmux presses each key by its tmux name, and a plain character literally", func(t *testing.T) {
		binary, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("tmux is required for this test")
		}
		// A server of this test's own, named by its socket path everywhere: the
		// wrapper is the tmux the dispatch runs, so it never reaches another server.
		root, err := os.MkdirTemp("/tmp", "pdmux-keys-")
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
		// The pane asks for application cursor keys, which tmux honours for a key
		// it presses by name, then echoes every byte it reads, control bytes made
		// visible.
		if output, err := exec.Command(wrapper, "new-session", "-d", "-s", "keys", "-x", "80", "-y", "10", "printf '\\033[?1h'; stty raw -echo; exec cat -vT").CombinedOutput(); err != nil {
			t.Fatalf("tmux: %v %s", err, output)
		}
		idOut, err := exec.Command(wrapper, "display-message", "-p", "-t", "keys", "#{session_id}").Output()
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		target := tmuxDispatch{tmux: wrapper, observer: activity.NewObserver(activity.Options{}), snapshot: activity.Snapshot, id: strings.TrimSpace(string(idOut))}
		capture := func() string {
			out, _ := exec.Command(wrapper, "capture-pane", "-p", "-t", "keys").Output()
			return strings.TrimSpace(string(out))
		}
		var seen dispatchLook
		deadline := time.Now().Add(5 * time.Second)
		for {
			seen, err = target.look(ctx)
			// Wait until cat, not the shell running stty, owns the pane.
			if err == nil && seen.pgid > 0 && seen.activity != nil && seen.activity.Program != nil && *seen.activity.Program == "cat" {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("the pane did not settle: %+v %v", seen.activity, err)
			}
			time.Sleep(50 * time.Millisecond)
		}
		for _, key := range []string{"escape", "down", "1", "y", "ctrl-c", "backtab", "tab", "space", "backspace", "n"} {
			if err := target.press(ctx, seen, key); err != nil {
				t.Fatalf("%s: %v", key, err)
			}
		}
		want := "^[^[OB1y^C^[[Z^I ^?n"
		for capture() != want {
			if time.Now().After(deadline.Add(5 * time.Second)) {
				t.Fatalf("pane shows %q, want %q", capture(), want)
			}
			time.Sleep(50 * time.Millisecond)
		}
		if err := target.press(ctx, seen, "f13"); err == nil {
			t.Fatal("an unknown key was pressed")
		}
	})
}

func TestTmuxServerAgain(t *testing.T) {
	t.Run("[TC-PDAUTO-077] a tmux server started again on its socket gives its panes new keys, and the records before it go", func(t *testing.T) {
		binary, err := exec.LookPath("tmux")
		if err != nil {
			t.Skip("tmux is required for this test")
		}
		// A server of this test's own: the wrapper is the only tmux on PATH, so the
		// agent's pass, which finds tmux by name, reaches this server and no other.
		root, err := os.MkdirTemp("/tmp", "pdmux-again-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(root) })
		t.Setenv("TMUX", "")
		socket := filepath.Join(root, "s")
		bin := filepath.Join(root, "bin")
		if err := os.MkdirAll(bin, 0o755); err != nil {
			t.Fatal(err)
		}
		wrapper := filepath.Join(bin, "tmux")
		script := fmt.Sprintf("#!/bin/sh\nexec %q -S %q -f /dev/null \"$@\"\n", binary, socket)
		if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
		t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
		records := filepath.Join(root, "activity")
		if err := os.MkdirAll(records, 0o700); err != nil {
			t.Fatal(err)
		}
		hooks := &activity.HookStore{Dir: records}
		observer := activity.NewObserver(activity.Options{Hooks: hooks})
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		// start runs a server whose one pane writes down what a hook in it would
		// read, and answers the key that hook computes and the session's id.
		start := func(run string) (string, string) {
			envFile := filepath.Join(root, run+".env")
			command := fmt.Sprintf(`printf '%%s\n%%s\n' "$TMUX" "$TMUX_PANE" > %q; exec cat`, envFile)
			if output, err := exec.Command(wrapper, "new-session", "-d", "-s", "again", "-x", "80", "-y", "10", command).CombinedOutput(); err != nil {
				t.Fatalf("tmux, %s server: %v %s", run, err, output)
			}
			deadline := time.Now().Add(5 * time.Second)
			var lines []string
			for {
				raw, _ := os.ReadFile(envFile)
				if lines = strings.Split(strings.TrimSpace(string(raw)), "\n"); len(lines) == 2 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("the pane wrote %q", raw)
				}
				time.Sleep(50 * time.Millisecond)
			}
			env := map[string]string{"TMUX": lines[0], "TMUX_PANE": lines[1]}
			key, ok := activity.KeyFromEnv(func(name string) string { return env[name] })
			if !ok {
				t.Fatalf("no key from %q", lines)
			}
			id, err := exec.Command(wrapper, "display-message", "-p", "-t", "again", "#{session_id}").Output()
			if err != nil {
				t.Fatal(err)
			}
			return key, strings.TrimSpace(string(id))
		}
		pass := func(id string) {
			annotateActivity(ctx, observer, nil, []protocol.MuxSession{{TmuxID: &id, Name: "again"}}, nil, time.Now())
		}
		exists := func(key string) bool {
			_, err := os.Lstat(filepath.Join(records, key+".tools"))
			return err == nil
		}

		first, id := start("first")
		pass(id)
		// The agent reads the record the hook writes.
		seen, err := tmuxDispatch{tmux: wrapper, observer: observer, snapshot: activity.Snapshot, id: id}.look(ctx)
		if err != nil || seen.key != first {
			t.Fatalf("the hook writes %q and the agent reads %q (%v)", first, seen.key, err)
		}
		if err := (activity.ToolRecord{Dir: records}).Append(first, activity.ToolLine{Kind: activity.LineStart, At: time.Now().UnixMilli(), ID: "a", Tool: "Bash", Command: "make"}, time.Now()); err != nil {
			t.Fatal(err)
		}

		raw, err := exec.Command(wrapper, "display-message", "-p", "#{pid}").Output()
		if err != nil {
			t.Fatal(err)
		}
		firstServer, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || firstServer <= 0 {
			t.Fatalf("server pid %q", raw)
		}
		if output, err := exec.Command(wrapper, "kill-server").CombinedOutput(); err != nil {
			t.Fatalf("kill-server: %v %s", err, output)
		}
		// kill-server answers before the server has exited, and a client that
		// reaches it then fails: a new server starts once the first one is gone.
		for deadline := time.Now().Add(5 * time.Second); syscall.Kill(firstServer, 0) == nil; {
			if time.Now().After(deadline) {
				t.Fatal("the first server did not exit")
			}
			time.Sleep(20 * time.Millisecond)
		}
		second, id := start("second")
		// tmux numbers the panes of the new server from %0 again: the same pane id.
		if pane := first[strings.LastIndex(first, "-"):]; !strings.HasSuffix(second, pane) {
			t.Fatalf("the panes differ, %q and %q: this does not test a pane id used again", first, second)
		}
		if second == first {
			t.Fatalf("the server started again gave its pane the key of the one before: %q", second)
		}
		if !exists(first) {
			t.Fatal("the record was gone before the agent looked")
		}
		pass(id)
		if exists(first) {
			t.Fatal("the record of the server before is still there after the agent saw the new one")
		}
	})
}
