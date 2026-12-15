package agent

import (
	"context"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// printedCLI is a shell whose command line runs something that prints rows
// before the CLI comes to the front (a cd hook printing a file), then the CLI:
// once Enter went in, each look is the next of looks (the last repeats), and a
// key moves the script to the look keyed names, when it names one.
type printedCLI struct {
	mu      sync.Mutex
	looks   []dispatchLook
	keyed   map[string]int
	at      int
	started bool
	writes  []string
}

func (c *printedCLI) look(context.Context) (dispatchLook, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.started {
		return at("shell", ""), nil
	}
	look := c.looks[min(c.at, len(c.looks)-1)]
	c.at++
	return look, nil
}

func (c *printedCLI) press(_ context.Context, _ dispatchLook, key string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.writes = append(c.writes, "key:"+key)
	if next, ok := c.keyed[key]; ok {
		c.at = next
	}
	return nil
}

func (c *printedCLI) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.writes = append(c.writes, text)
	c.started = c.started || text == "\r"
	return nil
}

func (c *printedCLI) keys() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.writes[2:])
}

// screenOf is a look of the CLI in state, as process pid, on lines with the
// cursor on row cursor.
func screenOf(state string, pid, cursor int, lines ...[]string) dispatchLook {
	look := at(state, "claude")
	look.aiPID, look.aiBefore = pid, pid
	look.screen.Lines = slices.Concat(lines...)
	look.screen.CursorY = cursor
	return look
}

// withCursor is the recorded question with its cursor on the option at position.
func withCursor(question *stage, position int) []string {
	lines := slices.Clone(question.lines)
	for i, row := range question.rows {
		mark := "   "
		if i == position {
			mark = " ❯ "
		}
		lines[row] = mark + question.texts[i]
	}
	return lines
}

func TestDispatchStartOwnScreen(t *testing.T) {
	_, project := ownHome(t)
	both := startConsent{bypassWarning: true, folderTrust: true}
	run := func(t *testing.T, folder string, consent startConsent, cli *printedCLI) protocol.DispatchResult {
		t.Helper()
		seen, err := quick().start(context.Background(), cli, "claude", "haiku", "", "bypass", folder, consent)
		return dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
	}

	t.Run("[TC-PDAGENT-337] a file printed before the CLI that holds the question gets no key, whether the CLI then asks or not", func(t *testing.T) {
		folder := project(t)
		command := []string{"$ cd -- " + folder + " && claude --dangerously-skip-permissions"}
		question := trustQuestion(t, "cl-folder-trust", folder)
		for name, printed := range map[string][]string{
			// The review's case: the plain question naming the folder, its cursor on No.
			"the plain question": withCursor(question, 0),
			// The whole dialog, its cursor already on accept.
			"the whole dialog, accept selected": withCursor(question, 1),
		} {
			below := len(command) + len(printed)
			for _, then := range []dispatchLook{
				screenOf("idle", 600, below+2, command, printed, []string{"", "❯ "}),
				screenOf("waiting", 600, below+len(printed), command, printed, withCursor(question, 0)),
			} {
				for _, consent := range []startConsent{both, {bypassWarning: true, folderTrust: true, judge: true}} {
					cli := &printedCLI{looks: []dispatchLook{screenOf("waiting", 600, below, command, printed), then}}
					result := run(t, folder, consent, cli)
					if keys := cli.keys(); len(keys) != 0 || result.Code != "START_WAITING" || result.FolderTrustAccepted ||
						!strings.Contains(result.Message, "already on the screen when the CLI came to the front") {
						t.Errorf("%s, then %s, judge %v: keys %q, result %+v", name, then.state(), consent.judge, keys, result)
					}
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-337] rows above the CLI's first draw are never read as its question", func(t *testing.T) {
		folder := project(t)
		command := []string{"$ cd -- " + folder + " && claude --dangerously-skip-permissions"}
		printed := append(withCursor(trustQuestion(t, "cl-folder-trust", folder), 1), "end of the file")
		below := len(command) + len(printed)
		// The CLI comes to the front under the file, then erases the row above its
		// first draw: the file's question is at the bottom of the screen.
		erased := slices.Clone(printed)
		erased[len(erased)-1] = ""
		cli := &printedCLI{looks: []dispatchLook{
			screenOf("unknown", 600, below, command, printed),
			screenOf("waiting", 600, below-1, command, erased),
		}}
		result := run(t, folder, both, cli)
		if keys := cli.keys(); len(keys) != 0 || result.Code != "START_WAITING" || result.FolderTrustAccepted {
			t.Fatalf("a question above the first draw: keys %q, result %+v", keys, result)
		}

		// A question below those rows is left to a person too: rows of a question
		// on the first screen may be the start of one the shell printed whose rest
		// the next look draws ([TC-PDAGENT-356]).
		own := withCursor(trustQuestion(t, "cl-folder-trust", folder), 0)
		moved := withCursor(trustQuestion(t, "cl-folder-trust", folder), 1)
		after := screenOf("idle", 600, 0, command, printed, []string{"❯ "})
		cli = &printedCLI{
			looks: []dispatchLook{
				screenOf("unknown", 600, below, command, printed),
				screenOf("waiting", 600, below+len(own), command, printed, own),
				screenOf("waiting", 600, below+len(own), command, printed, moved),
				after,
			},
			keyed: map[string]int{"down": 2, "enter": 3},
		}
		if result := run(t, folder, both, cli); result.Code != "START_WAITING" || result.FolderTrustAccepted || len(cli.keys()) != 0 ||
			!strings.Contains(result.Message, "already on the screen when the CLI came to the front") {
			t.Fatalf("a question below a printed one: keys %q, result %+v", cli.keys(), result)
		}
	})
}

func TestDispatchStartCLIInFront(t *testing.T) {
	_, project := ownHome(t)
	both := startConsent{bypassWarning: true, folderTrust: true}

	t.Run("[TC-PDAGENT-340] before any key the CLI in front is the process the start saw come to the front, run from its shell", func(t *testing.T) {
		folder := project(t)
		question := trustQuestion(t, "cl-folder-trust", folder)
		for name, pids := range map[string][2]int{"another process": {600, 700}, "one the shell did not run": {600, 0}, "never one the shell ran": {0, 0}} {
			cli := &printedCLI{looks: []dispatchLook{screenOf("unknown", pids[0], 0), screenOf("waiting", pids[1], 0, withCursor(question, 0))}}
			seen, err := quick().start(context.Background(), cli, "claude", "haiku", "", "bypass", folder, both)
			result := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
			if keys := cli.keys(); len(keys) != 0 || result.Code != "START_WAITING" || !strings.Contains(result.Message, "not the CLI this start ran") {
				t.Errorf("%s: keys %q, result %+v", name, keys, result)
			}
		}
		// Another process in front after the move: no Enter.
		cli := &printedCLI{
			looks: []dispatchLook{screenOf("unknown", 600, 0), screenOf("waiting", 600, 0, withCursor(question, 0)), screenOf("waiting", 700, 0, withCursor(question, 1))},
			keyed: map[string]int{"down": 2},
		}
		seen, err := quick().start(context.Background(), cli, "claude", "haiku", "", "bypass", folder, both)
		result := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
		if keys := cli.keys(); !slices.Equal(keys, []string{"key:down"}) || result.Code != "START_WAITING" || result.FolderTrustAccepted {
			t.Fatalf("another process after the move: keys %q, result %+v", keys, result)
		}
	})
}

// trustForms are the plain question as each known release draws it: Claude
// Code 2.1.346 and 2.1.347, which adds a sentence before the security guide.
var trustForms = []string{"cl-folder-trust", "cl347-folder-trust"}

func TestDispatchStartTrustForms(t *testing.T) {
	_, project := ownHome(t)
	both := startConsent{bypassWarning: true, folderTrust: true}
	run := func(t *testing.T, folder string, consent startConsent, cli *printedCLI) protocol.DispatchResult {
		t.Helper()
		seen, err := quick().start(context.Background(), cli, "claude", "haiku", "", "bypass", folder, consent)
		return dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
	}

	t.Run("[TC-PDAGENT-350] each known form is answered in a clean folder, and the folder rules hold for each", func(t *testing.T) {
		for _, form := range trustForms {
			folder := project(t)
			if result, keys := startIn(t, folder, trustQuestion(t, form, folder), warningStage(t)); result.Code != "ok" || !result.FolderTrustAccepted || !result.BypassWarningAccepted || len(keys) != 4 {
				t.Errorf("%s, a clean folder: keys %q, result %+v", form, keys, result)
			}
			below := project(t)
			place(t, below, "src/.claude/settings.json")
			if result, keys := startIn(t, below, trustQuestion(t, form, below)); len(keys) != 0 || deref(result.FolderTrustWhy) != "below" {
				t.Errorf("%s, settings below: keys %q, result %+v", form, keys, result)
			}
			if runtime.GOOS == "windows" {
				continue
			}
			shared := project(t)
			if err := os.Chmod(shared, 0o777); err != nil {
				t.Fatal(err)
			}
			if result, keys := startIn(t, shared, trustQuestion(t, form, shared)); len(keys) != 0 || deref(result.FolderTrustWhy) != "shared" {
				t.Errorf("%s, a folder every user can write: keys %q, result %+v", form, keys, result)
			}
		}
	})

	t.Run("[TC-PDAGENT-352] on each known form a printed question and one under another program get no key", func(t *testing.T) {
		for _, form := range trustForms {
			folder := project(t)
			command := []string{"$ cd -- " + folder + " && claude --dangerously-skip-permissions"}
			question := trustQuestion(t, form, folder)
			for name, printed := range map[string][]string{"the plain question": withCursor(question, 0), "the whole dialog, accept selected": withCursor(question, 1)} {
				below := len(command) + len(printed)
				cli := &printedCLI{looks: []dispatchLook{
					screenOf("waiting", 600, below, command, printed),
					screenOf("waiting", 600, below+len(printed), command, printed, withCursor(question, 0)),
				}}
				result := run(t, folder, both, cli)
				if keys := cli.keys(); len(keys) != 0 || result.Code != "START_WAITING" || result.FolderTrustAccepted ||
					!strings.Contains(result.Message, "already on the screen when the CLI came to the front") {
					t.Errorf("%s, %s printed: keys %q, result %+v", form, name, keys, result)
				}
			}
			cli := &printedCLI{looks: []dispatchLook{screenOf("unknown", 600, 0), screenOf("waiting", 700, 0, withCursor(question, 0))}}
			result := run(t, folder, both, cli)
			if keys := cli.keys(); len(keys) != 0 || result.Code != "START_WAITING" || !strings.Contains(result.Message, "not the CLI this start ran") {
				t.Errorf("%s, another program in front: keys %q, result %+v", form, keys, result)
			}
		}
	})
}
