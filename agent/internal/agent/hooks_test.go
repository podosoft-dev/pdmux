package agent

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func hookLook(checkedAt int64, states ...string) protocol.HookState {
	found := protocol.NewHookState()
	found.CheckedAt = checkedAt
	for i, state := range states {
		program := protocol.NewHookProgram()
		program.ID = []string{"claude", "codex", "opencode"}[i]
		program.State = state
		found.Programs = append(found.Programs, program)
	}
	return found
}

func hookBeats(h *harness) (carrying, total int, last *protocol.HookState) {
	for _, frame := range h.session.sent() {
		if beat, ok := frame.(*protocol.HeartbeatFrame); ok {
			total++
			if beat.Heartbeat.HookState != nil {
				carrying++
				last = beat.Heartbeat.HookState
			}
		}
	}
	return carrying, total, last
}

func TestHookStateReport(t *testing.T) {
	t.Run("[TC-PDAGENT-196] a reading goes out in one heartbeat, an unchanged one not at all, a changed one once", func(t *testing.T) {
		var report hookReport
		if report.forHeartbeat() != nil {
			t.Fatal("nothing to carry before the first reading")
		}
		if !report.store(hookLook(1, "absent")) {
			t.Fatal("the first reading did not count as news")
		}
		if report.forHeartbeat() == nil || report.forHeartbeat() != nil {
			t.Fatal("the first reading must go out on exactly one heartbeat")
		}
		if report.store(hookLook(2, "absent")) {
			t.Fatal("the same finding again counted as news")
		}
		if report.forHeartbeat() != nil {
			t.Fatal("an unchanged reading went out again")
		}
		if !report.store(hookLook(3, "partial")) {
			t.Fatal("a changed state was not news")
		}
		if beat := report.forHeartbeat(); beat == nil || beat.CheckedAt != 3 || beat.Programs[0].State != "partial" {
			t.Fatalf("the change went out as %+v", beat)
		}
		// A new connection has been told nothing, though nothing changed.
		report.connected()
		if report.forHeartbeat() == nil {
			t.Fatal("a new connection was not told the state it missed")
		}
	})

	t.Run("[TC-PDAGENT-197] the heartbeat on the wire carries it once, validated, and not on the hello", func(t *testing.T) {
		h := start(t, func(options *Options) {
			options.Hooks = func(context.Context, *protocol.AiPrograms) protocol.HookState {
				found := hookLook(1_785_000_000, "partial", "installed", "absent")
				n, m := 6, 8
				found.Programs[0].Found, found.Programs[0].Expected = &n, &m
				return found
			}
		})
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		waitUntil(t, "the reading", func() bool {
			h.agent.hooks.mu.Lock()
			defer h.agent.hooks.mu.Unlock()
			return h.agent.hooks.current != nil
		})
		for range 3 {
			h.agent.runHeartbeat(context.Background())
		}
		waitUntil(t, "the heartbeats", func() bool { _, total, _ := hookBeats(h); return total >= 3 })
		carrying, _, last := hookBeats(h)
		if carrying != 1 {
			t.Fatalf("%d heartbeats carried the hook state, want 1", carrying)
		}
		if last.Programs[0].State != "partial" || *last.Programs[0].Found != 6 || *last.Programs[0].Expected != 8 {
			t.Fatalf("the heartbeat carried %+v", last.Programs[0])
		}
	})

	t.Run("[TC-PDAGENT-198] the settings are read again only when the stamp moves or the interval passes", func(t *testing.T) {
		var looks, stamps atomic.Int32
		var stamp atomic.Value
		stamp.Store("a")
		h := start(t, func(options *Options) {
			options.Hooks = func(context.Context, *protocol.AiPrograms) protocol.HookState {
				looks.Add(1)
				return hookLook(1, "absent")
			}
			options.HooksStamp = func() string { stamps.Add(1); return stamp.Load().(string) }
			options.HooksPoll = 5 * time.Millisecond
			options.HooksInterval = time.Hour
		})
		h.welcome(nil)
		waitUntil(t, "the first reading", func() bool { return looks.Load() == 1 })
		waitUntil(t, "several polls", func() bool { return stamps.Load() >= 8 })
		if got := looks.Load(); got != 1 {
			t.Fatalf("%d readings with no change in 8 polls, want 1", got)
		}
		stamp.Store("b")
		waitUntil(t, "a reading after the file changed", func() bool { return looks.Load() == 2 })
		waitUntil(t, "more polls", func() bool { return stamps.Load() >= 20 })
		if got := looks.Load(); got != 2 {
			t.Fatalf("%d readings after one change, want 2", got)
		}
	})

	t.Run("[TC-PDAGENT-196] a reading is owed again after a beat that was not written", func(t *testing.T) {
		h := start(t, nil)
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		// A reading the wire refuses (a state word past the contract), put in
		// past the clamp: the heartbeat that carries it is not written.
		refused := hookLook(1, "absent")
		refused.Programs[0].State = "a-state-far-past-sixteen-characters"
		h.agent.hooks.mu.Lock()
		h.agent.hooks.current, h.agent.hooks.generation = &refused, 1
		h.agent.hooks.mu.Unlock()
		h.agent.runHeartbeat(context.Background())
		h.agent.hooks.mu.Lock()
		told := h.agent.hooks.told
		h.agent.hooks.mu.Unlock()
		if told != 0 {
			t.Fatal("a heartbeat that was not written counted as having told the state")
		}
		if carrying, _, _ := hookBeats(h); carrying != 0 {
			t.Fatalf("the refused heartbeat reached the server: %d", carrying)
		}
		// The next reading is valid, and the next beat carries it.
		if !h.agent.hooks.store(hookLook(2, "partial")) {
			t.Fatal("the new reading was not news")
		}
		h.agent.runHeartbeat(context.Background())
		waitUntil(t, "the owed reading", func() bool { carrying, _, _ := hookBeats(h); return carrying == 1 })
	})

	t.Run("[TC-PDAGENT-197] a reading is clamped to the contract so no heartbeat is refused for it", func(t *testing.T) {
		found := protocol.NewHookState()
		found.CheckedAt = 1
		for i := range 12 {
			program := protocol.NewHookProgram()
			program.ID = "program-" + string(rune('a'+i))
			program.State = "installed"
			found.Programs = append(found.Programs, program)
		}
		found.Programs[0].State = "a-state-far-past-sixteen-characters"
		long := string(make([]byte, 80))
		found.Programs[1].Version = &long
		found.Programs[2].ID = ""
		n := 99
		found.Programs[3].Found = &n
		found.Programs[3].Expected = &n
		var report hookReport
		report.store(found)
		got := report.forHeartbeat()
		if got == nil || len(got.Programs) != 8 {
			t.Fatalf("programs kept: %+v", got)
		}
		if got.Programs[0].State != "unknown" || got.Programs[1].Version != nil {
			t.Fatalf("an over-long state or version went out: %+v %+v", got.Programs[0], got.Programs[1])
		}
		for _, program := range got.Programs {
			if program.ID == "" || (program.Found != nil && *program.Found > 64) {
				t.Fatalf("a program past the contract went out: %+v", program)
			}
		}
		beat := protocol.NewHeartbeat()
		beat.HookState = got
		if _, err := protocol.EncodeUpstream(&protocol.HeartbeatFrame{Heartbeat: beat}); err != nil {
			t.Fatalf("the contract refuses a clamped reading: %v", err)
		}
	})

	t.Run("[TC-PDAGENT-193] the versions come from the agent's look at the installed CLIs, and a new look is read again", func(t *testing.T) {
		var versions atomic.Value
		versions.Store("")
		var asked atomic.Value
		h := start(t, func(options *Options) {
			options.Programs = func(context.Context) protocol.AiPrograms {
				found := protocol.NewAiPrograms()
				program := protocol.NewAiProgram()
				program.ID = "claude"
				if v := versions.Load().(string); v != "" {
					program.Version = &v
				}
				found.Programs = append(found.Programs, program)
				return found
			}
			options.ProgramsInterval = 20 * time.Millisecond
			options.Hooks = func(_ context.Context, programs *protocol.AiPrograms) protocol.HookState {
				version := "none"
				if programs != nil && len(programs.Programs) > 0 && programs.Programs[0].Version != nil {
					version = *programs.Programs[0].Version
				}
				asked.Store(version)
				return hookLook(1, "absent")
			}
			options.HooksPoll = 5 * time.Millisecond
		})
		h.welcome(nil)
		waitUntil(t, "a reading that has the first look", func() bool { v, _ := asked.Load().(string); return v == "none" })
		versions.Store("2.1.346")
		waitUntil(t, "a reading after the version appeared", func() bool { v, _ := asked.Load().(string); return v == "2.1.346" })
	})

	t.Run("[TC-PDAGENT-199] an agent given no reader sends no hook state", func(t *testing.T) {
		h := start(t, nil)
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		h.agent.runHeartbeat(context.Background())
		waitUntil(t, "a heartbeat", func() bool { _, total, _ := hookBeats(h); return total >= 1 })
		if carrying, _, _ := hookBeats(h); carrying != 0 {
			t.Fatal("a heartbeat carried hook state with no reader")
		}
	})
}
