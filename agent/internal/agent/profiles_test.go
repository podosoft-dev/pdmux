package agent

import (
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// serverProfile is a profile as the server sends it: every list present, as the
// contract's defaults make them.
func serverProfile(id string, rules []protocol.AiProfileRule) protocol.AiProfile {
	return protocol.AiProfile{ID: id, Names: []string{id}, Commands: []string{}, ListModels: []string{}, Rules: rules}
}

func TestServerAIProfiles(t *testing.T) {
	t.Run("[TC-PDAUTO-006] a profile whose rule does not compile is off and reported; the rest of the config applies", func(t *testing.T) {
		observer := activity.NewObserver(activity.Options{})
		h := start(t, func(options *Options) {
			options.Activity = observer
			options.DispatchOff = true
		})
		broken := `(?P<model`
		h.welcome(func(config *protocol.AgentConfig) {
			config.HeartbeatSec = 1
			config.UsageIntervalSec = 300
			config.AIProfiles = []protocol.AiProfile{
				serverProfile("aider", []protocol.AiProfileRule{{State: activity.StateIdle, Pattern: `^> $`}}),
				// A server's override of a built-in whose rule RE2 refuses: the built-in stays.
				serverProfile("claude", []protocol.AiProfileRule{{State: activity.StateBusy, Pattern: `(unclosed`}}),
				serverProfile("broken", []protocol.AiProfileRule{}),
			}
			config.AIProfiles[2].Model = &broken
		})

		waitUntil(t, "the configuration to be adopted", func() bool { return h.agent.UsageIntervalSec() == 300 })
		idsOf := func(profiles []activity.Profile) string {
			ids := []string{}
			for _, profile := range profiles {
				ids = append(ids, profile.ID)
			}
			return strings.Join(ids, ",")
		}
		// ⚠ applyConfig sets the usage interval before it compiles the profiles,
		// so the interval alone does not say the profiles are in: this read raced
		// the agent (1 in 50 under -race, 2026-12-14). Wait for the profiles to
		// change from the built-ins, then say what they became.
		builtins := idsOf(activity.Builtin())
		waitUntil(t, "the server's profiles to be adopted", func() bool { return idsOf(observer.Profiles()) != builtins })
		if got := idsOf(observer.Profiles()); got != "claude,codex,opencode,gemini,aider" {
			t.Fatalf("profiles = %s, want the built-ins and the one that compiled", got)
		}
		claude, _ := activity.Match(observer.Profiles(), []string{"claude"})
		builtin, _ := activity.Match(activity.Builtin(), []string{"claude"})
		if claude.Launch == nil || len(claude.Rules) != len(builtin.Rules) || len(claude.Rules) == 1 {
			t.Fatalf("claude = %+v, want the built-in kept over the override that did not compile", claude)
		}

		waitUntil(t, "the ai.profile_invalid diagnostic", func() bool {
			return hasDiagnostic(diagnosticsOf(h), collect.CodeAIProfileInvalid) != nil
		})
		entry := hasDiagnostic(diagnosticsOf(h), collect.CodeAIProfileInvalid)
		if entry.Level != protocol.DiagnosticWarn || !strings.Contains(entry.Message, "claude (rule 1") || !strings.Contains(entry.Message, "broken (model") || strings.Contains(entry.Message, "aider") {
			t.Fatalf("diagnostic = %+v, want both bad profiles named and the good one not", entry)
		}
	})
}
