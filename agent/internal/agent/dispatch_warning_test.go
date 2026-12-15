package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// recordedWarning is the bypass warning as Claude Code 2.1.346 drew it at 50
// columns, the rows the activity package's matcher is tested on.
func recordedWarning(t *testing.T) []string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "activity", "testdata", "screens", "cl50-bypass-warning.txt"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	return lines[1:]
}

// warningCLI is a shell in which the started CLI shows its bypass warning: the
// arrow keys move the cursor between the option rows, Enter on the accept
// option shows after, Enter on any other goes back to the shell.
type warningCLI struct {
	mu    sync.Mutex
	lines []string
	// rows are the option rows in lines, top to bottom, and texts what they say;
	// yes is the position of the accept option, cursor the selected one.
	rows        []int
	texts       []string
	yes, cursor int
	// stuck leaves the cursor where it is on an arrow key.
	stuck bool
	// moved is what the warning reads like once the cursor moved; nil keeps it.
	moved func([]string) []string
	// redrawing is how many looks after Enter still show the warning.
	redrawing                       int
	started, drawn, entered, exited bool
	after                           dispatchLook
	// refuse makes the n-th key refused (1-based), as a person's typing would.
	refuse int
	keys   int
	writes []string
}

func newWarningCLI(t *testing.T, after dispatchLook) *warningCLI {
	lines := recordedWarning(t)
	cli := &warningCLI{lines: lines, after: after, yes: 1}
	for i, line := range lines {
		text := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "❯"))
		if text == "No, exit" || text == "Yes, I accept" {
			cli.rows, cli.texts = append(cli.rows, i), append(cli.texts, text)
		}
	}
	return cli
}

func (c *warningCLI) screen() []string {
	lines := slices.Clone(c.lines)
	for position, row := range c.rows {
		if position == c.cursor {
			lines[row] = "  ❯ " + c.texts[position]
		} else {
			lines[row] = "    " + c.texts[position]
		}
	}
	if c.moved != nil && c.keys > 0 {
		lines = c.moved(lines)
	}
	return lines
}

func (c *warningCLI) look(context.Context) (dispatchLook, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch {
	case !c.started || c.exited:
		return at("shell", ""), nil
	case !c.drawn:
		c.drawn = true
		return starting("claude"), nil
	case c.entered && c.redrawing == 0:
		return c.after, nil
	case c.entered:
		c.redrawing--
	}
	look := at("waiting", "claude")
	look.screen.Lines = c.screen()
	return look, nil
}

func (c *warningCLI) press(_ context.Context, _ dispatchLook, key string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.keys++
	if c.keys == c.refuse {
		return refuse("SEND_INPUT_CHANGED", "A person typed")
	}
	c.writes = append(c.writes, "key:"+key)
	switch key {
	case "down":
		if !c.stuck {
			c.cursor = min(c.cursor+1, len(c.rows)-1)
		}
	case "up":
		if !c.stuck {
			c.cursor = max(c.cursor-1, 0)
		}
	case "enter":
		c.entered, c.exited = c.cursor == c.yes, c.cursor != c.yes
	}
	return nil
}

func (c *warningCLI) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.writes = append(c.writes, text)
	c.started = c.started || text == "\r"
	return nil
}

// keysAfterStart are the writes after the command line and its Enter.
func (c *warningCLI) keysAfterStart(t *testing.T) []string {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.writes) < 2 || c.writes[1] != "\r" {
		t.Fatalf("the CLI was not started: %q", c.writes)
	}
	return c.writes[2:]
}

func TestDispatchStartWarning(t *testing.T) {
	ctx := context.Background()
	ready := at("idle", "claude")

	t.Run("[TC-PDAUTO-049] with the owner's consent a start accepts the bypass warning and ends ready", func(t *testing.T) {
		for _, mode := range []string{"bypass", "planBypass"} {
			cli := newWarningCLI(t, ready)
			seen, err := quick().start(ctx, cli, "claude", "haiku", "", mode, "", startConsent{bypassWarning: true})
			codeIs(t, err, "ok")
			if got := cli.keysAfterStart(t); !slices.Equal(got, []string{"key:down", "key:enter"}) || !seen.bypassWarningAccepted || seen.state() != "idle" {
				t.Fatalf("%s: keys %q, accepted %v, ended %s", mode, got, seen.bypassWarningAccepted, seen.state())
			}
			result := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
			if result.Code != "ok" || !result.BypassWarningAccepted {
				t.Fatalf("%s: result %+v", mode, result)
			}
		}

		// The cursor already on the option: Enter after the read, and nothing else.
		on := newWarningCLI(t, ready)
		on.cursor = 1
		_, err := quick().start(ctx, on, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "ok")
		if got := on.keysAfterStart(t); !slices.Equal(got, []string{"key:enter"}) {
			t.Fatalf("keys %q", got)
		}

		// A CLI that still shows the warning for a few looks after Enter is not asked twice.
		slow := newWarningCLI(t, ready)
		slow.redrawing = 2
		patient := quick()
		patient.steadyFor = 200 * time.Millisecond
		_, err = patient.start(ctx, slow, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "ok")
		if got := slow.keysAfterStart(t); !slices.Equal(got, []string{"key:down", "key:enter"}) {
			t.Fatalf("keys %q", got)
		}
	})

	t.Run("[TC-PDAUTO-049] the option is the one that says accept, wherever the profile puts it", func(t *testing.T) {
		// A profile whose accept option is the first row, with the cursor on the second.
		defs, err := protocol.BuiltinAIProfiles()
		if err != nil {
			t.Fatal(err)
		}
		for i := range defs {
			if defs[i].ID == "claude" {
				reversed := *defs[i].BypassWarning
				reversed.Options = []string{reversed.Options[1], reversed.Options[0]}
				defs[i].BypassWarning = &reversed
			}
		}
		profiles, problems := activity.Compile(defs)
		if len(problems) > 0 {
			t.Fatal(problems)
		}
		d := quick()
		d.profiles = profiles
		cli := newWarningCLI(t, ready)
		cli.texts, cli.yes, cli.cursor = []string{"Yes, I accept", "No, exit"}, 0, 1
		_, err = d.start(ctx, cli, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "ok")
		if got := cli.keysAfterStart(t); !slices.Equal(got, []string{"key:up", "key:enter"}) {
			t.Fatalf("keys %q", got)
		}
	})

	t.Run("[TC-PDAUTO-050] without the consent, in another mode, or with no warning in the profile, a person decides", func(t *testing.T) {
		check := func(name string, d dispatcher, mode string, accept bool) {
			t.Helper()
			cli := newWarningCLI(t, ready)
			seen, err := d.start(ctx, cli, "claude", "", "", mode, "", startConsent{bypassWarning: accept})
			codeIs(t, err, "START_WAITING")
			if got := cli.keysAfterStart(t); len(got) != 0 || seen.bypassWarningAccepted {
				t.Fatalf("%s: keys %q, accepted %v", name, got, seen.bypassWarningAccepted)
			}
		}
		check("no consent", quick(), "bypass", false)
		check("no consent, plan then bypass", quick(), "planBypass", false)
		for _, mode := range []string{"default", "acceptEdits", "plan"} {
			check(mode, quick(), mode, true)
		}
		// A server's profile for the CLI that carries no warning replaces the built-in whole.
		bare := quick()
		bare.profiles = slices.Clone(bare.profiles)
		for i := range bare.profiles {
			if bare.profiles[i].ID == "claude" {
				bare.profiles[i].BypassWarning = nil
			}
		}
		check("no warning in the profile", bare, "bypass", true)

		// The frame as a server sends it: one that does not know the consent leaves it out.
		for _, frame := range []struct {
			json  string
			keys  []string
			wants string
		}{
			{`{"commandId":"c","backend":"tmux","tmuxId":"$1","action":"start","program":"claude","permissionMode":"bypass"}`, nil, "START_WAITING"},
			{`{"commandId":"c","backend":"tmux","tmuxId":"$1","action":"start","program":"claude","permissionMode":"bypass","acceptBypassWarning":true}`, []string{"key:down", "key:enter"}, "ok"},
		} {
			var command protocol.AgentDispatch
			if err := json.Unmarshal([]byte(frame.json), &command); err != nil {
				t.Fatal(err)
			}
			cli := newWarningCLI(t, ready)
			_, err := quick().run(ctx, cli, command)
			codeIs(t, err, frame.wants)
			if got := cli.keysAfterStart(t); !slices.Equal(got, frame.keys) {
				t.Fatalf("%s: keys %q", frame.json, got)
			}
		}
	})

	t.Run("[TC-PDAUTO-051] a warning worded differently, or another question, gets no key", func(t *testing.T) {
		reworded := newWarningCLI(t, ready)
		for i, line := range reworded.lines {
			reworded.lines[i] = strings.Replace(line, "accept all responsibility", "accept no responsibility", 1)
		}
		seen, err := quick().start(ctx, reworded, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "START_WAITING")
		if got := reworded.keysAfterStart(t); len(got) != 0 || seen.bypassWarningAccepted {
			t.Fatalf("reworded: keys %q", got)
		}

		trust := newWarningCLI(t, ready)
		trust.lines = []string{"user@host:~/proj$ claude --dangerously-skip-permissions", "──────────", " Do you trust the files in this folder?", " No, exit", " Yes, I trust this folder", " enter to confirm · esc to cancel"}
		trust.rows, trust.texts = []int{3, 4}, []string{"No, exit", "Yes, I trust this folder"}
		_, err = quick().start(ctx, trust, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "START_WAITING")
		if got := trust.keysAfterStart(t); len(got) != 0 {
			t.Fatalf("trust: keys %q", got)
		}
	})

	t.Run("[TC-PDAUTO-052] when the read after the move does not show accept selected, nothing more is sent", func(t *testing.T) {
		// A cursor that never moves: the move is pressed three times, and Enter never.
		stuck := newWarningCLI(t, ready)
		stuck.stuck = true
		seen, err := quick().start(ctx, stuck, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "START_WAITING")
		if got := stuck.keysAfterStart(t); !slices.Equal(got, []string{"key:down", "key:down", "key:down"}) || seen.bypassWarningAccepted {
			t.Fatalf("stuck: keys %q, accepted %v", got, seen.bypassWarningAccepted)
		}

		// The cursor moved, and the dialog is no longer the one matched.
		changed := newWarningCLI(t, ready)
		changed.moved = func(lines []string) []string {
			lines[len(lines)-1] = "  enter to confirm · esc to go back"
			return lines
		}
		_, err = quick().start(ctx, changed, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "START_WAITING")
		if got := changed.keysAfterStart(t); !slices.Equal(got, []string{"key:down"}) {
			t.Fatalf("changed: keys %q", got)
		}

		// A person typed: the guard refuses the move, and the start says the CLI asks.
		typed := newWarningCLI(t, ready)
		typed.refuse = 1
		_, err = quick().start(ctx, typed, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "START_WAITING")
		if got := typed.keysAfterStart(t); len(got) != 0 {
			t.Fatalf("typed: keys %q", got)
		}
	})

	t.Run("[TC-PDAUTO-053] a second question after the accepted warning stops the start, which says the warning was accepted", func(t *testing.T) {
		second := at("waiting", "claude")
		second.screen.Lines = []string{"──────────", " Do you trust the files in this folder?", " ❯ No, exit", "   Yes, I trust this folder", " enter to confirm · esc to cancel"}
		cli := newWarningCLI(t, second)
		seen, err := quick().start(ctx, cli, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "START_WAITING")
		if got := cli.keysAfterStart(t); !slices.Equal(got, []string{"key:down", "key:enter"}) {
			t.Fatalf("keys %q", got)
		}
		result := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
		if result.Code != "START_WAITING" || !result.BypassWarningAccepted || !strings.Contains(result.Message, "accepted") {
			t.Fatalf("result %+v", result)
		}

		// A start that never saw the warning says nothing was accepted.
		plain := &scripted{looks: []dispatchLook{at("shell", ""), at("shell", ""), at("idle", "claude")}}
		seen, err = quick().start(ctx, plain, "claude", "", "", "bypass", "", startConsent{bypassWarning: true})
		codeIs(t, err, "ok")
		if dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err).BypassWarningAccepted {
			t.Fatal("accepted a warning that was never shown")
		}
	})
}
