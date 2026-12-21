package agent

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// openMenus are the recorded screens that read idle while something of a
// person's stands where the input box was, or has the cursor: menus, the search
// of old prompts, shell mode, a long text whose beginning the box hides.
var openMenus = map[string]string{
	"cl353-menu-config": "claude", "cl353-menu-config-50": "claude",
	"cl353-menu-permissions": "claude", "cl353-menu-permissions-50": "claude", "cl353-menu-permissions-fullscreen": "claude",
	"cl353-menu-help": "claude", "cl353-menu-help-50": "claude",
	"cl353-menu-hooks": "claude", "cl353-menu-hooks-50": "claude",
	"cl353-menu-resume": "claude", "cl353-menu-resume-50": "claude",
	"cl353-menu-rewind-30":   "claude",
	"cl347-menu-permissions": "claude",
	"cl353-history-search":   "claude", "cl353-shell-mode": "claude",
	"cx179-menu-status": "codex",
	"cl353-agents":      "claude", "cl353-agents-50": "claude", "cl353-agents-classic": "claude", "cl353-agents-short": "claude",
	"cl353-draft-above-110": "claude",
}

func TestDispatchIntoAnOpenMenu(t *testing.T) {
	t.Run("[TC-PDAUTO-466] nothing is typed while a person has a menu of the CLI open", func(t *testing.T) {
		for name, profile := range openMenus {
			menu := recorded(t, profile, name)
			if menu.state() != activity.StateIdle {
				t.Errorf("%s reads %q: the state alone refuses it, so it proves nothing here", name, menu.state())
			}
			target := &scripted{looks: []dispatchLook{menu}}
			_, err := quick().send(context.Background(), target, "/exit", true)
			codeIs(t, err, "NOT_READY")
			if len(target.writes) != 0 {
				t.Errorf("%s: wrote %q", name, target.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-470] nothing is typed into the list of agents, and its box is refused also where its rows cannot be read as drawn", func(t *testing.T) {
		for _, name := range []string{"cl353-agents", "cl353-agents-50", "cl353-agents-classic", "cl353-agents-short"} {
			list := recorded(t, "claude", name)
			list.drawn = nil
			target := &scripted{looks: []dispatchLook{list}}
			_, err := quick().send(context.Background(), target, "hello", true)
			codeIs(t, err, "NOT_READY")
			if len(target.writes) != 0 {
				t.Errorf("%s: wrote %q", name, target.writes)
			}
		}
	})

	t.Run("[TC-PDAUTO-466] once the menu is closed the text goes in, also when it closes while the agent looks", func(t *testing.T) {
		menu, closed := recorded(t, "claude", "cl353-menu-permissions"), recorded(t, "claude", "cl353-menu-closed")
		for _, looks := range [][]dispatchLook{{closed}, {menu, closed}} {
			target := &scripted{looks: append(looks, recorded(t, "claude", "cl353-draft"), recorded(t, "claude", "cl353-busy"))}
			_, err := quick().send(context.Background(), target, "hello", true)
			codeIs(t, err, "ok")
			if got := strings.Join(target.writes, "|"); got != "hello|\r" {
				t.Fatalf("writes %q, want the text and one Enter", got)
			}
		}
	})

	t.Run("[TC-PDAUTO-466] a menu opened between the look and the paste gets nothing either", func(t *testing.T) {
		target := &scripted{
			looks:  []dispatchLook{recorded(t, "claude", "cl353-menu-closed"), recorded(t, "claude", "cl353-menu-permissions")},
			refuse: map[int]error{0: errors.New("SEND_OUTPUT_CHANGED")},
		}
		_, err := quick().send(context.Background(), target, "hello", true)
		codeIs(t, err, "NOT_READY")
		if len(target.writes) != 0 {
			t.Fatalf("wrote %q", target.writes)
		}
	})

	t.Run("[TC-PDAUTO-466] every recorded idle screen of every built-in CLI still takes a text", func(t *testing.T) {
		files, err := filepath.Glob(filepath.Join("..", "activity", "testdata", "screens", "*.txt"))
		if err != nil {
			t.Fatal(err)
		}
		taken := map[string]int{}
		for _, file := range files {
			name := strings.TrimSuffix(filepath.Base(file), ".txt")
			if strings.Contains(name, "-answer-") {
				continue // questions, recorded without the cursor
			}
			profile := map[string]string{"cl": "claude", "cx": "codex", "oc": "opencode", "gm": "gemini"}[name[:2]]
			look := recorded(t, profile, name)
			if _, menu := openMenus[name]; menu || look.state() != activity.StateIdle {
				if strings.Contains(name, "idle") {
					t.Errorf("%s reads %q", name, look.state())
				}
				continue
			}
			target := &scripted{looks: []dispatchLook{look}}
			_, _ = quick().send(context.Background(), target, "hello", false)
			if !slices.Equal(target.writes, []string{"hello"}) {
				t.Errorf("%s: wrote %q, want the text", name, target.writes)
			}
			taken[profile]++
		}
		t.Logf("idle screens that took the text: %v", taken)
		for _, profile := range []string{"claude", "codex", "opencode", "gemini"} {
			if taken[profile] < 2 {
				t.Errorf("%s: %d idle screens", profile, taken[profile])
			}
		}
	})

	t.Run("[TC-PDAUTO-466] a CLI whose profile says nothing of a box is typed into as it was, on idle alone", func(t *testing.T) {
		d := quick()
		for i := range d.profiles {
			d.profiles[i].Box = nil
		}
		target := &scripted{looks: []dispatchLook{recorded(t, "claude", "cl353-menu-permissions")}}
		_, _ = d.send(context.Background(), target, "hello", false)
		if !slices.Equal(target.writes, []string{"hello"}) {
			t.Fatalf("wrote %q, want the text", target.writes)
		}
	})
}
