//go:build linux

package agent

import (
	"strings"
	"testing"
)

// TestDispatchToANamedSessionRealCLI sends the sentence about notes to the real CLI (realCLI)
// started with a name, in panes not much wider than that name.
func TestDispatchToANamedSessionRealCLI(t *testing.T) {
	p := newRealCLI(t).openPane(t, "named")
	p.keys("claude --permission-mode default --name checkout-api-refactor-in-two-steps", "Enter")
	p.shows("manual mode on")
	for _, size := range [][2]string{{"45", "15"}, {"50", "15"}, {"56", "15"}, {"30", "15"}, {"100", "15"}} {
		t.Run("[TC-PDAUTO-903] with the real CLI the prompt goes in and is submitted at "+size[0]+" columns", func(t *testing.T) {
			p.tmux("resize-window", "-t", p.name, "-x", size[0], "-y", size[1])
			p.shows("manual mode on")
			if err := p.send(notePrompt, false); err != nil {
				t.Fatalf("typed and not confirmed: %v\n%s", err, p.screen())
			}
			if rule := p.screen(); !strings.Contains(rule, "↑") {
				t.Errorf("nothing of the prompt is out of sight, so this shows nothing:\n%s", rule)
			}
			p.keys("C-u", "C-u", "C-u", "C-u", "C-u", "C-u", "C-u", "C-u", "C-u", "C-u", "C-u", "C-u")
			p.shows("manual mode on")
			if err := p.send(notePrompt, true); err != nil {
				t.Fatalf("not submitted: %v\n%s", err, p.screen())
			}
			p.shows("manual mode on")
		})
	}
}
