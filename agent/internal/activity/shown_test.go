package activity

import (
	"regexp"
	"testing"
)

func TestShownPermissionMode(t *testing.T) {
	t.Run("[TC-PDAGENT-367] the built-in Claude Code profile reads auto mode off its footer, and a manual-mode screen shows default", func(t *testing.T) {
		var claude Profile
		for _, profile := range Builtin() {
			if profile.ID == "claude" {
				claude = profile
			}
		}
		if claude.ID == "" {
			t.Fatal("no built-in claude profile")
		}
		auto := Screen{Lines: []string{"❯ ", "────", "  ⏵⏵ auto mode on (shift+tab to cycle) · ← for …"}}
		if got := ReadScreen(claude, auto).PermissionMode; got != "auto" {
			t.Fatalf("auto footer: want permission mode auto, got %q", got)
		}
		manual := Screen{Lines: []string{"❯ ", "────", "  ⏸ manual mode on · ? for shortcuts      auto mode disabled by settings"}}
		if got := ReadScreen(claude, manual).PermissionMode; got != "default" {
			t.Fatalf("manual footer: want permission mode default, got %q", got)
		}
	})

	t.Run("[TC-PDAGENT-367] the footer is the lowest row: a line of output above it that looks like another mode's row does not count", func(t *testing.T) {
		profile := Profile{Shown: []ShownMode{
			{Mode: "default", Pattern: regexp.MustCompile(`^\s*⏸ manual mode on\b`)},
			{Mode: "auto", Pattern: regexp.MustCompile(`^\s*⏵⏵ auto mode on\b`)},
		}}
		inAuto := Screen{Lines: []string{"  ⏸ manual mode on", "❯ ", "────", "  ⏵⏵ auto mode on (shift+tab to cycle)"}}
		if got := ReadScreen(profile, inAuto).PermissionMode; got != "auto" {
			t.Fatalf("auto footer below a manual-looking line: want auto, got %q", got)
		}
		inManual := Screen{Lines: []string{"  ⏵⏵ auto mode on", "❯ ", "────", "  ⏸ manual mode on · ? for shortcuts"}}
		if got := ReadScreen(profile, inManual).PermissionMode; got != "default" {
			t.Fatalf("manual footer below an auto-looking line: want default, got %q", got)
		}
	})
}
