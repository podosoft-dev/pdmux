package agent

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// soonCLI is a CLI in front from the moment Enter went in that draws its first
// question drawAfter later, as a fast one does: until then each look is blank
// (the CLI in front, nothing drawn yet); after, each is inner's.
type soonCLI struct {
	inner     dispatchTarget
	blank     dispatchLook
	drawAfter time.Duration
	entered   time.Time
}

func (c *soonCLI) look(ctx context.Context) (dispatchLook, error) {
	if !c.entered.IsZero() && time.Since(c.entered) < c.drawAfter {
		return c.blank, nil
	}
	return c.inner.look(ctx)
}

func (c *soonCLI) write(ctx context.Context, seen dispatchLook, text string, paste, guardOutput bool) error {
	if text == "\r" && c.entered.IsZero() {
		c.entered = time.Now()
	}
	return c.inner.write(ctx, seen, text, paste, guardOutput)
}

func (c *soonCLI) press(ctx context.Context, seen dispatchLook, key string) error {
	return c.inner.press(ctx, seen, key)
}

// soon is quick with the start's real order of waits, scaled: the CLI draws
// 100 ms after Enter, a start that looked every pollEvery (300 ms) first saw
// it with its question drawn, and one that looks every sightEvery (5 ms) until
// it sees the CLI sees it blank. Claude Code 2.1.347 drew its bypass warning
// within the 250 ms the agent waited, in three starts of four.
func soon() dispatcher {
	d := quick()
	d.pollEvery, d.sightEvery, d.settleFor = 300*time.Millisecond, 5*time.Millisecond, 5*time.Second
	return d
}

func startResult(t *testing.T, d dispatcher, target dispatchTarget, folder string) protocol.DispatchResult {
	t.Helper()
	seen, err := d.start(context.Background(), target, "claude", "haiku", "", "bypass", folder, startConsent{bypassWarning: true, folderTrust: true})
	return dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
}

func TestDispatchStartSight(t *testing.T) {
	_, project := ownHome(t)

	t.Run("[TC-PDAGENT-355] the bypass warning a fast CLI draws soon after its start is accepted", func(t *testing.T) {
		warning := newWarningCLI(t, at("idle", "claude"))
		warning.drawn = true
		cli := &soonCLI{inner: warning, blank: starting("claude"), drawAfter: 100 * time.Millisecond}
		result := startResult(t, soon(), cli, project(t))
		if keys := warning.keysAfterStart(t); result.Code != "ok" || !result.BypassWarningAccepted || !slices.Equal(keys, []string{"key:down", "key:enter"}) {
			t.Fatalf("keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-356] a question the shell printed while the CLI came to the front gets no key", func(t *testing.T) {
		folder := project(t)
		command := []string{"$ cd -- " + folder + " && claude --dangerously-skip-permissions"}
		for name, printed := range map[string][]string{
			"the folder-trust question": withCursor(trustQuestion(t, "cl-folder-trust", folder), 1),
			"the bypass warning":        recordedWarning(t),
		} {
			// The look that first showed the CLI read the screen before the shell
			// printed: the CLI came to the front after that, and only then did its
			// process show.
			first := screenOf("unknown", 600, 1, command)
			first.aiBefore = 0
			below := 1 + len(printed)
			cli := &printedCLI{
				looks: []dispatchLook{first, screenOf("waiting", 600, below, command, printed), screenOf("idle", 600, 0, []string{"❯ "})},
				keyed: map[string]int{"down": 1, "enter": 2},
			}
			result := startResult(t, quick(), cli, folder)
			if keys := cli.keys(); len(keys) != 0 || result.Code != "START_WAITING" || !strings.Contains(result.Message, "already on the screen when the CLI came to the front") || result.BypassWarningAccepted || result.FolderTrustAccepted {
				t.Errorf("%s: keys %q, result %+v", name, keys, result)
			}

			// Half drawn: the CLI was in front before the first look read the screen,
			// but the pane had drawn the printed rows only up to half of the question's
			// top row (the cursor still on it); the next look shows the whole question.
			top := 0
			for !strings.HasPrefix(strings.TrimSpace(printed[top]), "─") {
				top++
			}
			row := []rune(printed[top])
			half := screenOf("unknown", 600, 1+top, command, printed[:top], []string{string(row[:len(row)/2])})
			cli = &printedCLI{
				looks: []dispatchLook{half, screenOf("waiting", 600, below, command, printed), screenOf("idle", 600, 0, []string{"❯ "})},
				keyed: map[string]int{"down": 1, "enter": 2},
			}
			result = startResult(t, quick(), cli, folder)
			if keys := cli.keys(); len(keys) != 0 || result.Code != "START_WAITING" || !strings.Contains(result.Message, "already on the screen when the CLI came to the front") || result.BypassWarningAccepted || result.FolderTrustAccepted {
				t.Errorf("%s, half drawn: keys %q, result %+v", name, keys, result)
			}
		}

		// A look whose process check before the screen did not show the CLI the
		// start saw is not the CLI's screen, though the CLI is in front after it.
		gone := screenOf("unknown", 600, 1, command)
		gone.aiPID = 0
		own := withCursor(trustQuestion(t, "cl-folder-trust", folder), 0)
		cli := &printedCLI{
			looks: []dispatchLook{screenOf("unknown", 600, 1, command), gone, screenOf("waiting", 600, 1+len(own), command, own), screenOf("idle", 600, 0, []string{"❯ "})},
			keyed: map[string]int{"down": 2, "enter": 3},
		}
		if result := startResult(t, quick(), cli, folder); len(cli.keys()) != 0 || result.Code != "START_WAITING" || !strings.Contains(result.Message, "not the CLI this start ran") {
			t.Errorf("the CLI not in front before the screen was read: keys %q, result %+v", cli.keys(), result)
		}
	})

	t.Run("[TC-PDAGENT-357] the folder-trust question a fast CLI draws soon after its start is answered", func(t *testing.T) {
		folder := project(t)
		command := []string{"$ cd -- " + folder + " && claude --dangerously-skip-permissions"}
		own := withCursor(trustQuestion(t, "cl-folder-trust", folder), 0)
		moved := withCursor(trustQuestion(t, "cl-folder-trust", folder), 1)
		inner := &printedCLI{
			looks: []dispatchLook{
				screenOf("waiting", 600, 1+len(own), command, own),
				screenOf("waiting", 600, 1+len(own), command, moved),
				screenOf("idle", 600, 0, []string{"❯ "}),
			},
			keyed: map[string]int{"down": 1, "enter": 2},
		}
		cli := &soonCLI{inner: inner, blank: screenOf("unknown", 600, 1, command), drawAfter: 100 * time.Millisecond}
		result := startResult(t, soon(), cli, folder)
		if keys := inner.keys(); result.Code != "ok" || !result.FolderTrustAccepted || !slices.Equal(keys, []string{"key:down", "key:enter"}) {
			t.Fatalf("the CLI's own question: keys %q, result %+v", keys, result)
		}

	})
}
