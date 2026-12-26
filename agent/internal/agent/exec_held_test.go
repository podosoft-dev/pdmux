package agent

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func heldIDs(items []heldResult) []string {
	ids := make([]string, 0, len(items))
	for _, item := range items {
		ids = append(ids, item.result.CommandID)
	}
	return ids
}

func heldID(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }

func heldExecResult(id string) protocol.ExecResult {
	result := protocol.NewExecResult()
	result.CommandID = id
	return result
}

// A command that ends while the server is away (a restart, a deploy) used to send
// its result once, into no socket, and the step that ran it waited for nothing.
func TestHeldExecResults(t *testing.T) {
	t.Run("[TC-PDAUTO-286] a command that ends while the server is away is answered after the next welcome, once", func(t *testing.T) {
		h := start(t, nil)
		h.welcome(nil)
		waitUntil(t, "the welcome to be adopted", func() bool { return h.agent.HostID() == testHostID })
		directory := t.TempDir()
		started, release := filepath.Join(directory, "started"), filepath.Join(directory, "release")
		command := protocol.NewAgentExec()
		command.CommandID = "00000000-0000-4000-8000-000000000286"
		command.Command = "sh"
		command.Args = []string{"-c", `touch "$1"; while [ ! -f "$2" ]; do sleep 0.02; done; echo built`, "pdmux-test", started, release}
		command.TimeoutMs = 15_000
		h.session.send(&protocol.ExecFrame{Exec: command})
		waitUntil(t, "the command to start", func() bool { _, err := os.Stat(started); return err == nil })

		// The server goes away and takes no connection until it is back.
		down := make(chan struct{})
		var back sync.Once
		up := func() { back.Do(func() { h.gate.Store(nil); close(down) }) }
		h.gate.Store(&down)
		// Before the harness closes its server, which waits for a held connection.
		t.Cleanup(up)
		before := h.session
		before.conn.CloseNow()
		waitUntil(t, "the agent to see the drop", func() bool { return !h.agent.client.Connected() })
		if err := os.WriteFile(release, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "the result to be held", func() bool { return h.agent.execHeld.count() == 1 })

		up()
		select {
		case h.session = <-h.accepted:
		case <-time.After(waitFor):
			t.Fatal("the agent never dialled again")
		}
		waitUntil(t, "the hello on the new connection", func() bool { return len(framesOf[*protocol.HelloFrame](h)) == 1 })
		if got := framesOf[*protocol.ExecResultFrame](h); len(got) != 0 {
			t.Fatalf("sent before the server welcomed the connection: %+v", got)
		}
		h.welcome(nil)
		waitUntil(t, "the held result", func() bool { return len(framesOf[*protocol.ExecResultFrame](h)) == 1 })
		got := framesOf[*protocol.ExecResultFrame](h)[0].Result
		if got.CommandID != command.CommandID || got.ExitCode != 0 || got.Stdout != "built\n" {
			t.Fatalf("result %+v", got)
		}
		if h.agent.execHeld.count() != 0 {
			t.Fatalf("still held: %d", h.agent.execHeld.count())
		}
		for _, frame := range before.sent() {
			if _, ok := frame.(*protocol.ExecResultFrame); ok {
				t.Fatal("the result reached the dropped connection too")
			}
		}

		// Sent once: the next connection gets nothing again.
		h.reconnect()
		h.welcome(nil)
		waitUntil(t, "a heartbeat on the next connection", func() bool { return len(framesOf[*protocol.HeartbeatFrame](h)) > 0 })
		if again := framesOf[*protocol.ExecResultFrame](h); len(again) != 0 {
			t.Fatalf("sent again: %+v", again)
		}
	})

	t.Run("[TC-PDAUTO-286] a result older than an hour is dropped with a line, the rest goes in order", func(t *testing.T) {
		var lines []string
		var mu sync.Mutex
		h := start(t, func(options *Options) {
			options.Logger = log.New(log.Options{Level: log.LevelInfo, Sink: func(line string) {
				mu.Lock()
				defer mu.Unlock()
				lines = append(lines, line)
			}})
		})
		h.welcome(nil)
		// Its line comes after what was held was sent: held before that, a result goes to the connection that ends now.
		waitUntil(t, "the welcome to be adopted", func() bool {
			mu.Lock()
			defer mu.Unlock()
			return slices.ContainsFunc(lines, func(line string) bool { return strings.Contains(line, "Adopted server configuration") })
		})
		now := time.Now()
		old, first, second := heldID(1), heldID(2), heldID(3)
		h.agent.execHeld.hold(heldExecResult(old), now.Add(-heldResultAge-time.Minute))
		h.agent.execHeld.hold(heldExecResult(first), now.Add(-heldResultAge+time.Minute))
		h.agent.execHeld.hold(heldExecResult(second), now)
		h.reconnect() // and welcomed
		waitUntil(t, "the held results", func() bool {
			if len(framesOf[*protocol.ExecResultFrame](h)) >= 2 {
				return true
			}
			mu.Lock()
			defer mu.Unlock()
			return slices.ContainsFunc(lines, func(line string) bool { return strings.Contains(line, "Sent held") })
		})
		var ids []string
		for _, frame := range framesOf[*protocol.ExecResultFrame](h) {
			ids = append(ids, frame.Result.CommandID)
		}
		mu.Lock()
		defer mu.Unlock()
		if !slices.Equal(ids, []string{first, second}) {
			t.Fatalf("sent %v; log %q", ids, lines)
		}
		if !slices.ContainsFunc(lines, func(line string) bool {
			return strings.Contains(line, "Dropped a held command result") && strings.Contains(line, old) && strings.Contains(line, "too old")
		}) {
			t.Fatalf("no line for the dropped result: %q", lines)
		}
	})

	t.Run("[TC-PDAUTO-286] at most heldResultsMax are held, the oldest go first, and what was not sent goes back ahead", func(t *testing.T) {
		var held execHeld
		at := time.Unix(1_797_000_000, 0)
		var dropped []heldResult
		for index := range heldResultsMax + 2 {
			dropped = append(dropped, held.hold(heldExecResult(fmt.Sprintf("c%02d", index)), at)...)
		}
		if !slices.Equal(heldIDs(dropped), []string{"c00", "c01"}) || held.count() != heldResultsMax {
			t.Fatalf("dropped %v, held %d", heldIDs(dropped), held.count())
		}
		taken := held.take()
		if held.count() != 0 || taken[0].result.CommandID != "c02" || taken[len(taken)-1].result.CommandID != fmt.Sprintf("c%02d", heldResultsMax+1) {
			t.Fatalf("taken %v", heldIDs(taken))
		}
		// While the first were being sent, one more ended; the unsent go back ahead of it.
		held.hold(heldExecResult("late"), at)
		if over := held.putBack(taken[30:]); len(over) != 0 {
			t.Fatalf("dropped %v", heldIDs(over))
		}
		if got := heldIDs(held.take()); !slices.Equal(got, append(heldIDs(taken[30:]), "late")) {
			t.Fatalf("order %v", got)
		}
	})
}
