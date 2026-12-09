package agent

import (
	"context"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func look(checkedAt int64, ids ...string) protocol.AiPrograms {
	found := protocol.NewAiPrograms()
	found.CheckedAt = checkedAt
	for _, id := range ids {
		program := protocol.NewAiProgram()
		program.ID = id
		version := "1.0.0"
		program.Version = &version
		found.Programs = append(found.Programs, program)
	}
	return found
}

// heartbeatsCarrying counts the heartbeats so far that carried a look.
func heartbeatsCarrying(h *harness) (carrying, total int) {
	for _, frame := range h.session.sent() {
		if beat, ok := frame.(*protocol.HeartbeatFrame); ok {
			total++
			if beat.Heartbeat.AIPrograms != nil {
				carrying++
			}
		}
	}
	return carrying, total
}

func TestProgramsOnTheWire(t *testing.T) {
	t.Run("[TC-PDAUTO-008] a look the hello missed goes out in one heartbeat, and only one", func(t *testing.T) {
		release := make(chan struct{})
		h := start(t, func(options *Options) {
			options.Programs = func(ctx context.Context) protocol.AiPrograms {
				select {
				case <-release:
				case <-ctx.Done():
				}
				return look(1_785_000_000, "claude", "codex")
			}
		})
		for _, frame := range h.session.sent() {
			if hello, ok := frame.(*protocol.HelloFrame); ok && hello.Hello.AIPrograms != nil {
				t.Fatal("hello carried a look that had not finished")
			}
		}
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		waitUntil(t, "the first heartbeat", func() bool { _, total := heartbeatsCarrying(h); return total == 1 })
		if carrying, _ := heartbeatsCarrying(h); carrying != 0 {
			t.Fatal("a heartbeat carried a look before there was one")
		}

		close(release)
		waitUntil(t, "the look", func() bool {
			h.agent.programs.mu.Lock()
			defer h.agent.programs.mu.Unlock()
			return h.agent.programs.current != nil
		})
		h.agent.runHeartbeat(context.Background())
		h.agent.runHeartbeat(context.Background())
		waitUntil(t, "two more heartbeats", func() bool { _, total := heartbeatsCarrying(h); return total == 3 })
		carrying, _ := heartbeatsCarrying(h)
		if carrying != 1 {
			t.Fatalf("%d heartbeats carried the look, want exactly 1", carrying)
		}
		for _, frame := range h.session.sent() {
			if beat, ok := frame.(*protocol.HeartbeatFrame); ok && beat.Heartbeat.AIPrograms != nil {
				if got := describePrograms(*beat.Heartbeat.AIPrograms); got != "claude 1.0.0, codex 1.0.0" {
					t.Errorf("the heartbeat carried %s", got)
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-008] a new connection's hello carries the last look, and each later look goes out once", func(t *testing.T) {
		var p programs
		if p.forHello() != nil || p.forHeartbeat() != nil {
			t.Fatal("nothing to carry before the first look")
		}
		p.store(look(1, "claude"))
		if p.forHeartbeat() == nil {
			t.Fatal("the first look did not go out on the connection that missed it")
		}
		if p.forHeartbeat() != nil {
			t.Fatal("the same look went out twice")
		}
		// A reconnect: the hello carries it, so the heartbeats after it do not.
		if hello := p.forHello(); hello == nil || hello.CheckedAt != 1 {
			t.Fatalf("hello carried %v", hello)
		}
		if p.forHeartbeat() != nil {
			t.Fatal("a heartbeat repeated what the hello said")
		}
		// The hourly look, even unchanged, refreshes what the server holds.
		if changed := p.store(look(2, "claude")); changed {
			t.Error("an unchanged look reported a change")
		}
		if beat := p.forHeartbeat(); beat == nil || beat.CheckedAt != 2 {
			t.Fatalf("the hourly look went out as %v", beat)
		}
		if changed := p.store(look(3, "claude", "codex")); !changed {
			t.Error("a new program did not count as a change")
		}
	})
}
