package agent

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestUnheardHookReason(t *testing.T) {
	reasonOf := func(state protocol.HookState, id string) string {
		for _, program := range state.Programs {
			if program.ID == id && program.Reason != nil {
				return *program.Reason
			}
		}
		return ""
	}

	t.Run("[TC-PDAGENT-498] an unheard CLI whose hooks are installed gets the reason no-signal, and no other does", func(t *testing.T) {
		found := hookLook(1, "installed", "installed", "partial")
		trust := "needs-trust"
		found.Programs = append(found.Programs, protocol.NewHookProgram())
		found.Programs[3].ID, found.Programs[3].State, found.Programs[3].Reason = "gemini", "installed", &trust
		got := withUnheard(found, []string{"codex", "opencode", "gemini"})
		for id, want := range map[string]string{"claude": "", "codex": "no-signal", "opencode": "", "gemini": "needs-trust"} {
			if reason := reasonOf(got, id); reason != want {
				t.Errorf("%s: reason %q, want %q", id, reason, want)
			}
		}
		if reasonOf(found, "codex") != "" {
			t.Error("the reading it was given changed")
		}
	})

	// running is an agent whose observer says unheard what heard holds.
	running := func(t *testing.T) (*atomic.Value, func() string) {
		t.Helper()
		var heard atomic.Value
		heard.Store([]string(nil))
		h := start(t, func(options *Options) {
			options.Hooks = func(context.Context, *protocol.AiPrograms) protocol.HookState {
				return hookLook(1, "installed", "installed")
			}
			options.HooksStamp = func() string { return "same" }
			options.HooksUnheard = func() []string { return heard.Load().([]string) }
			options.HooksPoll = 5 * time.Millisecond
			options.HooksInterval = time.Hour
		})
		h.welcome(nil)
		current := func() string {
			h.agent.hooks.mu.Lock()
			defer h.agent.hooks.mu.Unlock()
			if h.agent.hooks.current == nil {
				return "none"
			}
			return reasonOf(*h.agent.hooks.current, "codex")
		}
		waitUntil(t, "the first reading", func() bool { return current() == "" })
		return &heard, current
	}

	t.Run("[TC-PDAGENT-498] the host reads again and reports it when a CLI becomes unheard", func(t *testing.T) {
		heard, current := running(t)
		heard.Store([]string{"codex"})
		waitUntil(t, "no-signal", func() bool { return current() == "no-signal" })
	})

	t.Run("[TC-PDAGENT-500] the reason goes when the CLI's hooks reach a session again", func(t *testing.T) {
		heard, current := running(t)
		heard.Store([]string{"codex"})
		waitUntil(t, "no-signal", func() bool { return current() == "no-signal" })
		heard.Store([]string(nil))
		waitUntil(t, "no-signal gone", func() bool { return current() == "" })
	})
}
