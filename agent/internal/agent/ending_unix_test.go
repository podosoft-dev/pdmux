//go:build !windows

package agent

import (
	"context"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	hostsession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
)

// stubborn ignores both signals a shell gets when its terminal closes.
const stubborn = `trap '' TERM HUP; echo held; while :; do sleep 0.2; done`

func alive(pid int) bool { return syscall.Kill(pid, 0) == nil }

// shellPid waits until the pane's program has written held, and returns its process id.
func (h *harness) shellPid(termID string) int {
	h.t.Helper()
	pid, output := 0, ""
	waitUntil(h.t, "the shell of "+termID, func() bool {
		output = ""
		for _, frame := range h.session.sent() {
			upstream, ok := frame.(*protocol.TerminalUpstream)
			if !ok {
				continue
			}
			switch f := upstream.Frame.(type) {
			case *protocol.TerminalReady:
				if f.TermID == termID && f.Pid != nil {
					pid = *f.Pid
				}
			case *protocol.TerminalOutput:
				if f.TermID == termID {
					output += f.Data
				}
			}
		}
		return pid != 0 && strings.Contains(output, "held")
	})
	h.t.Cleanup(func() {
		if alive(pid) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	return pid
}

func (h *harness) terminal(frame protocol.TerminalClientFrame) {
	h.t.Helper()
	h.session.send(&protocol.TerminalDownstream{Frame: frame})
}

func (h *harness) openShell(termID string) {
	h.t.Helper()
	h.terminal(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: termID, Target: protocol.TerminalTarget{Kind: protocol.TerminalShell, Cols: 80, Rows: 24}})
}

// realShells is an agent whose plain shells are real ones running script, and a native
// session in an engine of its own, as on a host.
func realShells(t *testing.T, script string) (*harness, *hostsession.Client) {
	t.Helper()
	// Started under nohup, this process ignores SIGHUP and gives that to what it starts. A signal
	// with a handler is back at its default in a child.
	hups := make(chan os.Signal, 1)
	signal.Notify(hups, syscall.SIGHUP)
	t.Cleanup(func() { signal.Stop(hups) })
	// A socket path has a length limit that t.TempDir can pass.
	root, err := os.MkdirTemp("/tmp", "pdx-end-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	ctx, stop := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() {
		served <- hostsession.Serve(ctx, root, "0.1.0", func(cols, rows int, _ string) (hostsession.Process, error) {
			return term.Spawn(term.Spec{File: "/bin/sh", Cols: cols, Rows: rows})
		})
	}()
	t.Cleanup(func() { stop(); <-served })
	client := &hostsession.Client{Root: root, Version: "0.1.0"}
	waitUntil(t, "the session engine", func() bool {
		_, err := client.Request(context.Background(), hostsession.Request{Action: "ping"})
		return err == nil
	})
	h := start(t, func(options *Options) {
		options.NativeSessions = client
		options.SpawnPTY = func(spec term.Spec) (term.Process, error) {
			return term.Spawn(term.Spec{File: "/bin/sh", Args: []string{"-c", script}, Cols: spec.Cols, Rows: spec.Rows})
		}
	})
	h.session.send(&protocol.WelcomeFrame{HostID: testHostID, Config: testConfig(nil), ServerVersion: "0.1.0-spec", TerminalScreenProtocol: 1})
	return h, client
}

// nativePid opens the native session work and returns its shell's process id.
func (h *harness) nativePid(client *hostsession.Client) int {
	h.t.Helper()
	backend, name, intent := "native", "work", "create"
	h.terminal(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "n", Target: protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &backend, Session: &name, Intent: &intent, Cols: 80, Rows: 24}})
	pid := 0
	waitUntil(h.t, "the native session", func() bool {
		list, err := client.Request(context.Background(), hostsession.Request{Action: "list"})
		if err == nil && len(list.Sessions) == 1 && list.Sessions[0].Attached == 1 {
			pid = *list.Sessions[0].PID
		}
		return pid != 0
	})
	return pid
}

func TestShellsEndBeforeTheAgent(t *testing.T) {
	t.Run("[TC-PDTERM-284] the agent stops only after a shell it closed is gone", func(t *testing.T) {
		h, client := realShells(t, stubborn)
		native := h.nativePid(client)
		h.openShell("a")
		pid := h.shellPid("a")
		h.terminal(&protocol.TerminalClose{Type: protocol.TermClose, TermID: "a"})
		waitUntil(t, "the pane to close", func() bool { shell, _ := h.agent.TerminalPanes(); return shell == 0 })
		h.stop()
		<-h.done
		if alive(pid) {
			t.Fatal("the closed shell outlived the agent")
		}
		if !alive(native) {
			t.Fatal("a native session nobody closed ended with the agent")
		}
	})

	t.Run("[TC-PDTERM-284] a restart ends the shells and keeps the panes and the native session", func(t *testing.T) {
		h, client := realShells(t, stubborn)
		native := h.nativePid(client)
		h.openShell("closed")
		h.openShell("open")
		closed, open := h.shellPid("closed"), h.shellPid("open")
		h.terminal(&protocol.TerminalClose{Type: protocol.TermClose, TermID: "closed"})
		waitUntil(t, "the pane to close", func() bool { shell, _ := h.agent.TerminalPanes(); return shell == 1 })
		h.session.forget()
		h.agent.EndTerminals()
		if alive(closed) || alive(open) {
			t.Fatalf("a shell outlived the restart: closed %v, open %v", alive(closed), alive(open))
		}
		if !alive(native) {
			t.Fatal("a native session nobody closed ended with the restart")
		}
		// The server would end the pane in the browser instead of opening it on the next agent.
		for _, frame := range h.session.sent() {
			if upstream, ok := frame.(*protocol.TerminalUpstream); ok {
				if exit, ok := upstream.Frame.(*protocol.TerminalExit); ok {
					t.Fatalf("the server was told that pane %q ended", exit.TermID)
				}
			}
		}
	})

	t.Run("[TC-PDTERM-284] a shell at its prompt does not hold the agent back", func(t *testing.T) {
		// An interactive shell ignores SIGTERM and ends when its terminal goes.
		h, _ := realShells(t, `trap '' TERM; echo held; while :; do sleep 0.2; done`)
		h.openShell("a")
		pid := h.shellPid("a")
		started := time.Now()
		h.agent.EndTerminals()
		took := time.Since(started)
		if alive(pid) {
			t.Fatal("the shell outlived the restart")
		}
		// Measured under 1 ms; the forced end comes after 2 s.
		if took > time.Second {
			t.Fatalf("the restart waited %v for a shell that ends when its terminal goes", took)
		}
	})
}
