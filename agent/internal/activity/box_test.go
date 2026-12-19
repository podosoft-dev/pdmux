package activity

import (
	"slices"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestBoxShown(t *testing.T) {
	claude, codex := profileNamed(t, "claude"), profileNamed(t, "codex")

	t.Run("[TC-PDAUTO-466] the input box is the prompt's row in its frame, with a session's name in it and in a pane of a few columns or rows too", func(t *testing.T) {
		for name, profile := range map[string]Profile{
			"cl353-menu-closed": claude, "cl353-idle-named": claude, "cl353-idle-named-20": claude,
			"cl353-idle-short-6": claude, "cl353-idle-short-4": claude,
			"cx179-idle": codex, "cx179-idle-20": codex,
		} {
			if shown, known := BoxShown(profile, loadScreen(t, name)); !shown || !known {
				t.Errorf("%s: shown %v known %v, want the box", name, shown, known)
			}
		}
	})

	t.Run("[TC-PDAUTO-466] a prompt's echo, half a frame, typed text and a cursor somewhere else are not the empty box", func(t *testing.T) {
		rule := strings.Repeat("─", 30)
		box := func(change func(*Screen)) Screen {
			screen := Screen{Lines: []string{"● An answer.", rule, "❯\u00a0Try \"fix the test\"", rule, "  ? for shortcuts"}, CursorX: 2, CursorY: 2}
			change(&screen)
			return screen
		}
		if shown, _ := BoxShown(claude, box(func(*Screen) {})); !shown {
			t.Fatal("the box itself is not shown: the cases below say nothing")
		}
		for name, screen := range map[string]Screen{
			"an echo":                  box(func(s *Screen) { s.Lines[1], s.Lines[3] = "", "" }),
			"no rule above":            box(func(s *Screen) { s.Lines[1] = "" }),
			"no rule below":            box(func(s *Screen) { s.Lines[3] = "" }),
			"typed text":               box(func(s *Screen) { s.CursorX = 8 }),
			"another row":              box(func(s *Screen) { s.CursorX, s.CursorY = 10, 4 }),
			"before the prompt's mark": box(func(s *Screen) { s.CursorX = 0 }),
			"one row":                  {Lines: []string{"❯ "}, CursorX: 2},
			"an unread screen":         {},
		} {
			if shown, known := BoxShown(claude, screen); shown || !known {
				t.Errorf("%s: shown %v known %v, want no box", name, shown, known)
			}
		}
	})

	t.Run("[TC-PDAUTO-466] a profile that says nothing of a box has none to tell, and one whose frame does not compile is left out", func(t *testing.T) {
		defs, err := protocol.BuiltinAIProfiles()
		if err != nil {
			t.Fatal(err)
		}
		def := defs[slices.IndexFunc(defs, func(d protocol.AiProfile) bool { return d.ID == "claude" })]
		def.Box = nil
		profiles, problems := Compile([]protocol.AiProfile{def})
		if len(problems) != 0 || len(profiles) != 1 {
			t.Fatalf("problems %v", problems)
		}
		if shown, known := BoxShown(profiles[0], loadScreen(t, "cl353-menu-closed")); shown || known {
			t.Fatalf("shown %v known %v, want neither", shown, known)
		}
		for _, box := range []protocol.AiProfileBox{{Top: "(", Bottom: "─"}, {Top: "─", Bottom: "("}} {
			def.Box = &box
			if profiles, problems := Compile([]protocol.AiProfile{def}); len(profiles) != 0 || len(problems) != 1 {
				t.Fatalf("%+v: compiled", box)
			}
		}
	})
}
