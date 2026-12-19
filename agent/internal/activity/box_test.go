package activity

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestBoxShown(t *testing.T) {
	claude, codex := profileNamed(t, "claude"), profileNamed(t, "codex")

	t.Run("[TC-PDAUTO-466] the input box is the prompt's row in its frame, with a session's name in it and in a pane of a few columns or rows too", func(t *testing.T) {
		for name, profile := range map[string]Profile{
			"cl353-menu-closed": claude, "cl353-idle-named": claude, "cl353-idle-named-20": claude,
			"cl353-idle-short-6": claude, "cl353-idle-short-4": claude,
			"cx179-idle": codex, "cx179-idle-20": codex, "cx179-idle-no-color": codex,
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

	t.Run("[TC-PDAUTO-470] the box of the list of agents, which starts a new session, is not the prompt's", func(t *testing.T) {
		rule := strings.Repeat("─", 18)
		for name, screen := range map[string]Screen{
			"110 columns":  loadScreen(t, "cl353-agents"),
			"50 columns":   loadScreen(t, "cl353-agents-50"),
			"main screen":  loadScreen(t, "cl353-agents-classic"),
			"8 rows":       loadScreen(t, "cl353-agents-short"),
			"a broken row": {Lines: []string{rule, "❯ describe a task"}, CursorX: 2, CursorY: 1},
		} {
			if state := ReadScreen(claude, screen).State; state != StateIdle {
				t.Errorf("%s reads %q: the state alone refuses it, so it proves nothing here", name, state)
			}
			if shown, known := BoxShown(claude, screen); shown || !known {
				t.Errorf("%s: shown %v known %v, want no box", name, shown, known)
			}
		}
		// The same screen with the prompt's own hint is the prompt's box.
		own := loadScreen(t, "cl353-agents")
		own.Lines[own.CursorY] = "❯ describe the failing test"
		if shown, _ := BoxShown(claude, own); !shown {
			t.Error("another hint in that frame is refused as well")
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

func TestOwnMenu(t *testing.T) {
	claude := profileNamed(t, "claude")

	t.Run("[TC-PDAUTO-472] the menus that read as a question are told from the questions of every recorded screen", func(t *testing.T) {
		files, err := filepath.Glob(filepath.Join("testdata", "screens", "cl*.txt"))
		if err != nil {
			t.Fatal(err)
		}
		menus, questions := 0, 0
		for _, file := range files {
			name := strings.TrimSuffix(filepath.Base(file), ".txt")
			if strings.Contains(name, "-answer-") {
				continue // recorded without the cursor; TestDispatchKeysIntoAnOwnMenu reads them
			}
			screen := loadScreen(t, name)
			own := strings.HasPrefix(name, "cl353-own-")
			// One of them reads idle: at 30 columns its hint is broken above the last rule.
			if got, want := OwnMenu(claude, screen), own || name == "cl353-menu-rewind-30"; got != want {
				t.Errorf("%s: a menu %v, want %v", name, got, want)
			}
			if state := ReadScreen(claude, screen).State; own && state != StateWaiting {
				t.Errorf("%s reads %q: the state alone refuses it, so it proves nothing here", name, state)
			} else if state == StateWaiting && !own {
				questions++
			}
			if own {
				menus++
			}
		}
		t.Logf("%d menus, %d questions", menus, questions)
		if menus < 12 || questions < 13 {
			t.Errorf("%d menus and %d questions were read", menus, questions)
		}
	})

	t.Run("[TC-PDAUTO-472] a question that says a menu's words is a question", func(t *testing.T) {
		rule := strings.Repeat("─", 40)
		for _, lines := range [][]string{
			{rule, "  Ask · Theme", "", "  Which theme?", "", "  ❯ 1. Effort", "    2. Rewind", "", "  ↑/↓ to navigate · enter to select · esc to cancel"},
			{rule, "  Theme", "", "  s to use this session only", "", rule, "  Ask · Colour", "", "  ❯ 1. Red", "", "  enter to select · esc to cancel"},
			{rule, " Ready to code?", "", "  Theme", "", "  Effort", "", " ❯ 1. Yes, and switch to BYPASS PERMISSIONS for this session", "", " enter to select · esc to cancel"},
		} {
			if OwnMenu(claude, Screen{Lines: lines}) {
				t.Errorf("%q is taken for a menu", lines)
			}
		}
		if !OwnMenu(claude, Screen{Lines: []string{"  Theme", "  Choose the text style", "  esc to cancel"}}) {
			t.Error("a menu whose title is the screen's first row is not told")
		}
	})
}

// TestNamedSession plays screens of Claude Code 2.1.353 sessions with a name,
// which stands in the input box's frame, against the hook record of a question.
func TestNamedSession(t *testing.T) {
	now := time.Unix(1_784_000_000, 0)
	table := fakeTable{procs: []Proc{
		{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "bash"},
		{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"},
	}}
	// open is what a session shows while its hook says a permission question is
	// open, after each wait since the hook spoke.
	open := func(t *testing.T, screen Screen, waits ...time.Duration) []string {
		t.Helper()
		store, clock := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}, now
		observer := observerAt(t, table, &clock, store)
		ask := protocol.NewMuxAsk()
		ask.Kind, ask.Text = AskPermission, "touch made-here"
		if err := store.Write("n-named", HookRecord{Adapter: "claude", State: StateWaiting, Event: "PermissionRequest", PID: 600, At: now.UnixMilli(), Ask: &ask}); err != nil {
			t.Fatal(err)
		}
		var states []string
		for _, wait := range waits {
			clock = now.Add(wait)
			got := observer.Begin().Observe(Target{Key: "n-named", ShellPID: 100, Screen: func() (Screen, bool) { return screen, true }})
			ended := ""
			if got.Ended != nil {
				ended = *got.Ended
			}
			states = append(states, got.State+" "+ended)
		}
		return states
	}

	t.Run("[TC-PDAUTO-471] the interrupt notice above the box of a session with a name ends the turn at once", func(t *testing.T) {
		if got := open(t, loadScreen(t, "cl353-named-interrupted"), 0); got[0] != StateIdle+" "+EndedInterrupt {
			t.Fatalf("got %q, want idle, ended by the interrupt", got)
		}
	})

	t.Run("[TC-PDAUTO-471] a question closed in a session with a name ends after three seconds of the box, and not before", func(t *testing.T) {
		got := open(t, loadScreen(t, "cl353-named-ask-closed"), 0, 2*time.Second, 3*time.Second)
		if want := []string{StateWaiting + " ", StateWaiting + " ", StateIdle + " " + EndedInterrupt}; !slices.Equal(got, want) {
			t.Fatalf("got %q, want %q", got, want)
		}
	})

	t.Run("[TC-PDAUTO-471] the box with a name holds the text last sent, and a frame the terminal cut is still the box's", func(t *testing.T) {
		claude, rule := profileNamed(t, "claude"), strings.Repeat("─", 30)
		for _, top := range []string{rule + " build the thing ─", rule + "�", rule} {
			if !BoxHolds(claude, Screen{Lines: []string{"", top, "❯ fix the test", rule}, CursorX: 14, CursorY: 2}, "fix the test") {
				t.Errorf("%q: the box under it is not found", top)
			}
		}
		if BoxHolds(claude, Screen{Lines: []string{"", "Named build the thing", "❯ fix the test", rule}, CursorX: 14, CursorY: 2}, "fix the test") {
			t.Error("a prompt's echo under a line of text is taken for the box")
		}
	})
}
