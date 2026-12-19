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

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// recordedTrust is the folder-trust question as Claude Code 2.1.346 drew it at
// 100 columns, naming folder.
func recordedTrust(t *testing.T, folder string) []string {
	return recordedScreen(t, "cl-folder-trust", folder)
}

// recordedScreen is a recorded screen (activity/testdata/screens) with its
// generic folder replaced by folder.
func recordedScreen(t *testing.T, name, folder string) []string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "activity", "testdata", "screens", name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")[1:]
	for i, line := range lines {
		lines[i] = strings.Replace(line, "/home/user/work/issue-42", folder, 1)
	}
	return lines
}

// stage is one dialog of a CLI's start: its rows, the option rows in them with
// what they say, the accept option's position and the selected one.
type stage struct {
	lines       []string
	rows        []int
	texts       []string
	yes, cursor int
}

func newStage(lines []string, options ...string) *stage {
	s := &stage{lines: lines, yes: len(options) - 1}
	for i, line := range lines {
		text := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "❯"))
		if slices.Contains(options, text) {
			s.rows, s.texts = append(s.rows, i), append(s.texts, text)
		}
	}
	return s
}

func trustStage(t *testing.T, folder string) *stage {
	return newStage(recordedTrust(t, folder), "No, exit", "Yes, I trust this folder")
}

func warningStage(t *testing.T) *stage {
	return newStage(recordedWarning(t), "No, exit", "Yes, I accept")
}

// dialogsCLI is a shell in which the started CLI asks its stages in order: the
// arrow keys move the cursor, Enter on the accept option shows the next stage
// (after the last, after), Enter on any other goes back to the shell.
type dialogsCLI struct {
	mu      sync.Mutex
	stages  []*stage
	at      int
	after   dispatchLook
	started bool
	exited  bool
	// moved is what the current stage reads like once a key moved its cursor.
	moved func([]string) []string
	keyed bool
	// deaf is how many arrow keys the CLI drops, as one starting slowly did.
	deaf int
	// drawn is set once the CLI was seen in front before its first draw.
	drawn  bool
	writes []string
}

func (c *dialogsCLI) look(context.Context) (dispatchLook, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.started || c.exited {
		return at("shell", ""), nil
	}
	if !c.drawn {
		c.drawn = true
		return starting("claude"), nil
	}
	if c.at >= len(c.stages) {
		return c.after, nil
	}
	s := c.stages[c.at]
	lines := slices.Clone(s.lines)
	for position, row := range s.rows {
		if position == s.cursor {
			lines[row] = " ❯ " + s.texts[position]
		} else {
			lines[row] = "   " + s.texts[position]
		}
	}
	if c.moved != nil && c.keyed {
		lines = c.moved(lines)
	}
	look := at("waiting", "claude")
	look.screen.Lines = lines
	return look, nil
}

func (c *dialogsCLI) press(_ context.Context, _ dispatchLook, key string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.writes = append(c.writes, "key:"+key)
	s := c.stages[c.at]
	if (key == "down" || key == "up") && c.deaf > 0 {
		c.deaf--
		return nil
	}
	switch key {
	case "down":
		s.cursor, c.keyed = min(s.cursor+1, len(s.rows)-1), true
	case "up":
		s.cursor, c.keyed = max(s.cursor-1, 0), true
	case "enter":
		if s.cursor == s.yes {
			c.at, c.keyed = c.at+1, false
		} else {
			c.exited = true
		}
	}
	return nil
}

func (c *dialogsCLI) write(_ context.Context, _ dispatchLook, text string, _, _ bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.writes = append(c.writes, text)
	c.started = c.started || text == "\r"
	return nil
}

func (c *dialogsCLI) keysAfterStart(t *testing.T) []string {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.writes) < 2 || c.writes[1] != "\r" {
		t.Fatalf("the CLI was not started: %q", c.writes)
	}
	return c.writes[2:]
}

// physicalDir is a new folder, as the CLI writes it.
func physicalDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestDispatchStartFolderTrust(t *testing.T) {
	ctx := context.Background()
	ready := at("idle", "claude")
	both := startConsent{bypassWarning: true, folderTrust: true}
	enter := []string{"key:down", "key:enter"}

	t.Run("[TC-PDAUTO-055] with the owner's consent a start accepts the question for the folder it named, alone or with the warning in either order", func(t *testing.T) {
		folder := physicalDir(t)
		for _, mode := range []string{"bypass", "planBypass"} {
			for name, stages := range map[string][]*stage{
				"alone":           {trustStage(t, folder)},
				"measured order":  {trustStage(t, folder), warningStage(t)},
				"the other order": {warningStage(t), trustStage(t, folder)},
			} {
				cli := &dialogsCLI{stages: stages, after: ready}
				seen, err := quick().start(ctx, cli, "claude", "haiku", "", mode, folder, both)
				codeIs(t, err, "ok")
				want := enter
				if len(stages) == 2 {
					want = append(slices.Clone(enter), enter...)
				}
				if got := cli.keysAfterStart(t); !slices.Equal(got, want) || !seen.folderTrustAccepted || seen.bypassWarningAccepted != (len(stages) == 2) {
					t.Fatalf("%s, %s: keys %q, trust %v, warning %v", mode, name, got, seen.folderTrustAccepted, seen.bypassWarningAccepted)
				}
				result := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
				if result.Code != "ok" || !result.FolderTrustAccepted {
					t.Fatalf("%s, %s: result %+v", mode, name, result)
				}
			}
		}

		// The folder named through the home folder, and through a link: the CLI writes the folder itself.
		t.Setenv("HOME", filepath.Dir(folder))
		link := filepath.Join(physicalDir(t), "link")
		if err := os.Symlink(folder, link); err != nil {
			t.Fatal(err)
		}
		for _, cwd := range []string{"~/" + filepath.Base(folder), link, folder + "/"} {
			cli := &dialogsCLI{stages: []*stage{trustStage(t, folder)}, after: ready}
			seen, err := quick().start(ctx, cli, "claude", "", "", "bypass", cwd, both)
			codeIs(t, err, "ok")
			if got := cli.keysAfterStart(t); !slices.Equal(got, enter) || !seen.folderTrustAccepted {
				t.Fatalf("%s: keys %q", cwd, got)
			}
		}
	})

	t.Run("[TC-PDAUTO-056] without the consent, in a mode that asks, or with no question in the profile, a person decides", func(t *testing.T) {
		folder := physicalDir(t)
		check := func(name string, d dispatcher, mode string, consent startConsent) {
			t.Helper()
			cli := &dialogsCLI{stages: []*stage{trustStage(t, folder)}, after: ready}
			seen, err := d.start(ctx, cli, "claude", "", "", mode, folder, consent)
			codeIs(t, err, "START_WAITING")
			if got := cli.keysAfterStart(t); len(got) != 0 || seen.folderTrustAccepted {
				t.Fatalf("%s: keys %q, accepted %v", name, got, seen.folderTrustAccepted)
			}
		}
		check("the warning's consent only", quick(), "bypass", startConsent{bypassWarning: true})
		for _, mode := range []string{"default", "acceptEdits", "plan"} {
			check(mode, quick(), mode, both)
		}
		bare := quick()
		bare.profiles = slices.Clone(bare.profiles)
		for i := range bare.profiles {
			if bare.profiles[i].ID == "claude" {
				bare.profiles[i].FolderTrust = nil
			}
		}
		check("no question in the profile", bare, "planBypass", both)

		// The frame as a server sends it: one that does not hold the consent leaves it out.
		for _, frame := range []struct {
			extra string
			keys  []string
			wants string
		}{
			{`"acceptBypassWarning":true`, nil, "START_WAITING"},
			{`"acceptBypassWarning":true,"acceptFolderTrust":true`, enter, "ok"},
		} {
			body := `{"commandId":"c","backend":"tmux","tmuxId":"$1","action":"start","program":"claude","permissionMode":"planBypass","cwd":` + quoted(t, folder) + `,` + frame.extra + `}`
			var command protocol.AgentDispatch
			if err := json.Unmarshal([]byte(body), &command); err != nil {
				t.Fatal(err)
			}
			cli := &dialogsCLI{stages: []*stage{trustStage(t, folder)}, after: ready}
			_, err := quick().run(ctx, cli, command)
			codeIs(t, err, frame.wants)
			if got := cli.keysAfterStart(t); !slices.Equal(got, frame.keys) {
				t.Fatalf("%s: keys %q", frame.extra, got)
			}
		}
	})

	t.Run("[TC-PDAUTO-057] a question about another folder, or a start whose folder cannot be resolved, gets no key", func(t *testing.T) {
		folder, other := physicalDir(t), physicalDir(t)
		for name, c := range map[string]struct {
			shown, cwd string
		}{
			"another folder":    {other, folder},
			"a folder inside":   {folder + "/sub", folder},
			"the parent":        {filepath.Dir(folder), folder},
			"no folder named":   {folder, ""},
			"a missing folder":  {folder + "/gone", folder + "/gone"},
			"a relative folder": {folder, filepath.Base(folder)},
		} {
			cli := &dialogsCLI{stages: []*stage{trustStage(t, c.shown), warningStage(t)}, after: ready}
			seen, err := quick().start(ctx, cli, "claude", "", "", "bypass", c.cwd, both)
			if name == "a relative folder" {
				codeIs(t, err, "LAUNCH_CWD_INVALID")
				continue
			}
			codeIs(t, err, "START_WAITING")
			if got := cli.keysAfterStart(t); len(got) != 0 || seen.folderTrustAccepted {
				t.Fatalf("%s: keys %q", name, got)
			}
		}

		// A folder too long for one row wraps, and reads as another folder.
		lines := recordedTrust(t, folder)
		for i, line := range lines {
			if strings.TrimSpace(line) == folder {
				cut := len(folder) / 2
				lines = slices.Insert(lines, i+1, " "+folder[cut:])
				lines[i] = " " + folder[:cut]
				break
			}
		}
		cli := &dialogsCLI{stages: []*stage{newStage(lines, "No, exit", "Yes, I trust this folder")}, after: ready}
		_, err := quick().start(ctx, cli, "claude", "", "", "bypass", folder, both)
		codeIs(t, err, "START_WAITING")
		if got := cli.keysAfterStart(t); len(got) != 0 {
			t.Fatalf("wrapped: keys %q", got)
		}

		// The question worded differently is not the one the consent covers.
		reworded := trustStage(t, folder)
		for i, line := range reworded.lines {
			reworded.lines[i] = strings.Replace(line, "execute files here", "execute anything", 1)
		}
		cli = &dialogsCLI{stages: []*stage{reworded}, after: ready}
		_, err = quick().start(ctx, cli, "claude", "", "", "bypass", folder, both)
		codeIs(t, err, "START_WAITING")
		if got := cli.keysAfterStart(t); len(got) != 0 {
			t.Fatalf("reworded: keys %q", got)
		}
	})

	t.Run("[TC-PDAUTO-058] a move the CLI dropped is pressed again, at most three times, and Enter only after the read shows accept", func(t *testing.T) {
		folder := physicalDir(t)
		for deaf, want := range map[int][]string{
			1: {"key:down", "key:down", "key:enter"},
			2: {"key:down", "key:down", "key:down", "key:enter"},
			3: {"key:down", "key:down", "key:down"},
		} {
			cli := &dialogsCLI{stages: []*stage{trustStage(t, folder)}, after: ready, deaf: deaf}
			seen, err := quick().start(ctx, cli, "claude", "", "", "planBypass", folder, both)
			if got := cli.keysAfterStart(t); !slices.Equal(got, want) || seen.folderTrustAccepted != (deaf < 3) {
				t.Fatalf("%d dropped: keys %q, accepted %v (%v)", deaf, got, seen.folderTrustAccepted, err)
			}
			if deaf < 3 {
				codeIs(t, err, "ok")
			} else {
				codeIs(t, err, "START_WAITING")
			}
		}
		// The warning after it gets the same care.
		cli := &dialogsCLI{stages: []*stage{trustStage(t, folder), warningStage(t)}, after: ready, deaf: 1}
		_, err := quick().start(ctx, cli, "claude", "", "", "bypass", folder, both)
		codeIs(t, err, "ok")
		if got := cli.keysAfterStart(t); !slices.Equal(got, []string{"key:down", "key:down", "key:enter", "key:down", "key:enter"}) {
			t.Fatalf("keys %q", got)
		}
	})

	t.Run("[TC-PDAUTO-058] when the read after the move names another folder, Enter is not pressed", func(t *testing.T) {
		folder, other := physicalDir(t), physicalDir(t)
		cli := &dialogsCLI{stages: []*stage{trustStage(t, folder)}, after: ready}
		cli.moved = func(lines []string) []string {
			for i, line := range lines {
				lines[i] = strings.Replace(line, folder, other, 1)
			}
			return lines
		}
		seen, err := quick().start(ctx, cli, "claude", "", "", "planBypass", folder, both)
		codeIs(t, err, "START_WAITING")
		if got := cli.keysAfterStart(t); !slices.Equal(got, []string{"key:down"}) || seen.folderTrustAccepted {
			t.Fatalf("keys %q, accepted %v", got, seen.folderTrustAccepted)
		}
	})

	t.Run("[TC-PDAUTO-059] a question after the accepted one stops the start, which says what was accepted", func(t *testing.T) {
		folder := physicalDir(t)
		// The warning's consent not given: the trust is accepted, the warning goes to a person.
		cli := &dialogsCLI{stages: []*stage{trustStage(t, folder), warningStage(t)}, after: ready}
		seen, err := quick().start(ctx, cli, "claude", "", "", "bypass", folder, startConsent{folderTrust: true})
		codeIs(t, err, "START_WAITING")
		result := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
		if got := cli.keysAfterStart(t); !slices.Equal(got, enter) || !result.FolderTrustAccepted || result.BypassWarningAccepted ||
			!strings.Contains(result.Message, "folder-trust question was accepted") {
			t.Fatalf("keys %q, result %+v", got, result)
		}

		// A start that never saw the question says nothing was accepted.
		plain := &scripted{looks: []dispatchLook{at("shell", ""), at("shell", ""), at("idle", "claude")}}
		seen, err = quick().start(ctx, plain, "claude", "", "", "bypass", folder, both)
		codeIs(t, err, "ok")
		if got := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err); got.FolderTrustAccepted || got.BypassWarningAccepted {
			t.Fatalf("result %+v", got)
		}
	})
}

func quoted(t *testing.T, text string) string {
	t.Helper()
	data, err := json.Marshal(text)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// trustQuestion is a recorded folder-trust question naming folder, as a stage.
func trustQuestion(t *testing.T, name, folder string) *stage {
	return newStage(recordedScreen(t, name, folder), "No, exit", "Yes, I trust this folder")
}

// place makes each path under root: a name ending in "/" a folder, any other an
// empty file.
func place(t *testing.T, root string, paths ...string) {
	t.Helper()
	for _, path := range paths {
		full := filepath.Join(root, path)
		if strings.HasSuffix(path, "/") {
			if err := os.MkdirAll(full, 0o755); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// startIn starts claude in bypass with both consents in folder, the CLI asking
// stages, and returns the result and the keys pressed after the command line.
func startIn(t *testing.T, folder string, stages ...*stage) (protocol.DispatchResult, []string) {
	t.Helper()
	cli := &dialogsCLI{stages: stages, after: at("idle", "claude")}
	seen, err := quick().start(context.Background(), cli, "claude", "haiku", "", "bypass", folder, startConsent{bypassWarning: true, folderTrust: true})
	return dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err), cli.keysAfterStart(t)
}

// wordings are the folder-trust questions Claude Code 2.1.346 asks about a folder
// that declares something, and what each names (activity's trustWordings).
var wordings = map[string][]string{
	"cl-folder-trust-settings":       {"settings"},
	"cl-folder-trust-plugin":         {"settings"},
	"cl-folder-trust-local":          {"settings"},
	"cl-folder-trust-hooks-settings": {"settings", "hooks"},
	"cl-folder-trust-hooks":          {"settings", "hooks"},
	"cl-folder-trust-two":            {"settings", "hooks"},
	"cl-folder-trust-two-hooks":      {"settings", "hooks"},
	"cl-folder-trust-mcp":            {"mcp"},
	"cl-folder-trust-hooks-mcp":      {"settings", "hooks", "mcp"},
	"cl-folder-trust-local-mcp":      {"settings", "hooks", "mcp"},
	// Claude Code 2.1.347.
	"cl347-folder-trust-hooks": {"settings", "hooks"},
	"cl347-folder-trust-mcp":   {"mcp"},
}

// ownHome gives the test a home folder of its own, where the walk up from a
// project stops, and a maker of new project folders in it.
func ownHome(t *testing.T) (string, func(*testing.T) string) {
	home := physicalDir(t)
	t.Setenv("HOME", home)
	return home, func(t *testing.T) string {
		t.Helper()
		folder, err := os.MkdirTemp(home, "project-")
		if err != nil {
			t.Fatal(err)
		}
		return folder
	}
}

func TestDispatchStartFolderTrustDeclared(t *testing.T) {
	home, project := ownHome(t)

	t.Run("[TC-PDAGENT-295] a question that names anything to load waits for a person, the plugin's settings too, and nothing is pressed", func(t *testing.T) {
		folder := project(t)
		for name, want := range wordings {
			result, keys := startIn(t, folder, trustQuestion(t, name, folder), warningStage(t))
			if result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustAccepted || result.BypassWarningAccepted || !slices.Equal(result.FolderTrustDeclares, want) {
				t.Errorf("%s: keys %q, result %+v", name, keys, result)
			}
		}
		// The plain question in a folder that declares nothing is still answered.
		result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder), warningStage(t))
		if result.Code != "ok" || !result.FolderTrustAccepted || len(keys) != 4 || len(result.FolderTrustDeclares) != 0 {
			t.Fatalf("the plain question: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAGENT-296] before any key it looks in the folder and each folder above it, up to the home folder, whatever the screen says", func(t *testing.T) {
		for _, c := range []struct {
			name  string
			files []string
			want  []string
		}{
			{"settings in the folder", []string{"p/.claude/settings.json"}, []string{"settings"}},
			{"local settings in the folder", []string{"p/.claude/settings.local.json"}, []string{"settings"}},
			{"settings above it", []string{".claude/settings.local.json", "p/"}, []string{"settings"}},
			{"servers in the folder", []string{"p/.mcp.json"}, []string{"mcp"}},
			{"servers above it", []string{".mcp.json", "p/"}, []string{"mcp"}},
			{"both", []string{"p/.claude/settings.json", ".mcp.json"}, []string{"settings", "mcp"}},
		} {
			above := project(t)
			place(t, above, c.files...)
			folder := filepath.Join(above, "p")
			result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder), warningStage(t))
			if result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustAccepted || !slices.Equal(result.FolderTrustDeclares, c.want) {
				t.Errorf("%s: keys %q, result %+v", c.name, keys, result)
			}
		}

		// The home folder's own .claude is the account's settings: not the project's.
		place(t, home, ".claude/settings.json", ".claude/settings.local.json")
		folder := project(t)
		if result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder)); result.Code != "ok" || !result.FolderTrustAccepted || len(keys) != 2 {
			t.Fatalf("the account's settings: keys %q, result %+v", keys, result)
		}
		// A .mcp.json in the home folder is above every project in it.
		place(t, home, ".mcp.json")
		result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder))
		if result.Code != "START_WAITING" || len(keys) != 0 || !slices.Equal(result.FolderTrustDeclares, []string{"mcp"}) {
			t.Fatalf("servers in the home folder: keys %q, result %+v", keys, result)
		}
		if err := os.Remove(filepath.Join(home, ".mcp.json")); err != nil {
			t.Fatal(err)
		}

		// Outside the home folder, up to the file system root: a .claude above counts there.
		outside := physicalDir(t)
		place(t, outside, ".claude/settings.json", "srv/p/")
		folder = filepath.Join(outside, "srv", "p")
		if result, keys := startIn(t, folder, trustQuestion(t, "cl-folder-trust", folder)); result.Code != "START_WAITING" || len(keys) != 0 || !slices.Equal(result.FolderTrustDeclares, []string{"settings"}) {
			t.Fatalf("outside the home folder: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAUTO-468] what comes into the folder between the first look and Enter leaves the question to a person", func(t *testing.T) {
		for _, c := range []struct {
			name, file string
			want       []string
			why        string
		}{
			{"settings in the folder", "p/.claude/settings.json", []string{"settings"}, ""},
			{"servers above it", ".mcp.json", []string{"mcp"}, ""},
			{"settings below it", "p/sub/.claude/settings.json", []string{"settings"}, protocol.FolderTrustWhyBelow},
		} {
			above := project(t)
			place(t, above, "p/")
			folder := filepath.Join(above, "p")
			cli := &dialogsCLI{stages: []*stage{quietStage(t, "cl353-folder-trust", folder)}, after: at("idle", "claude")}
			cli.moved = func(lines []string) []string {
				place(t, above, c.file)
				return lines
			}
			seen, err := quick().start(context.Background(), cli, "claude", "", "", "bypass", folder, startConsent{bypassWarning: true, folderTrust: true})
			result := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
			why := ""
			if result.FolderTrustWhy != nil {
				why = *result.FolderTrustWhy
			}
			if keys := cli.keysAfterStart(t); !slices.Equal(keys, []string{"key:down"}) || result.Code != "START_WAITING" || result.FolderTrustAccepted ||
				!slices.Equal(result.FolderTrustDeclares, c.want) || why != c.why || result.FolderTrustFolder == nil || *result.FolderTrustFolder != folder {
				t.Errorf("%s: keys %q, result %+v", c.name, keys, result)
			}
		}
	})

	t.Run("[TC-PDAGENT-299] the result names what the question named and what the folder holds, beside accepted false, and the reason says it", func(t *testing.T) {
		folder := project(t)
		place(t, folder, ".mcp.json")
		result, _ := startIn(t, folder, trustQuestion(t, "cl-folder-trust-hooks", folder))
		if !slices.Equal(result.FolderTrustDeclares, []string{"settings", "hooks", "mcp"}) || result.FolderTrustAccepted ||
			!strings.Contains(result.Message, "(a folder-trust question: the folder declares project settings, hooks that run commands and MCP servers, and a start answers it only for a folder that declares nothing)") {
			t.Fatalf("%+v", result)
		}
		// No consent to answer it: the folder is not looked in, and nothing is said about it.
		cli := &dialogsCLI{stages: []*stage{trustQuestion(t, "cl-folder-trust-hooks", folder)}, after: at("idle", "claude")}
		seen, err := quick().start(context.Background(), cli, "claude", "", "", "bypass", folder, startConsent{bypassWarning: true})
		codeIs(t, err, "START_WAITING")
		got := dispatchResult(protocol.AgentDispatch{CommandID: "c", Action: "start"}, seen, err)
		if data, _ := json.Marshal(got); got.FolderTrustAccepted || !strings.Contains(string(data), `"folderTrustDeclares":[]`) || strings.Contains(got.Message, "declares") {
			t.Fatalf("without the consent: %s", data)
		}
		// Accepted, so it declared nothing.
		plain := project(t)
		if result, _ := startIn(t, plain, trustQuestion(t, "cl-folder-trust", plain)); !result.FolderTrustAccepted || len(result.FolderTrustDeclares) != 0 {
			t.Fatalf("accepted: %+v", result)
		}
	})

	t.Run("[TC-PDAGENT-300] a wording no CLI has drawn yet waits, and says what the folder holds", func(t *testing.T) {
		newer := func(folder string) *stage {
			lines := recordedScreen(t, "cl-folder-trust", folder)
			for i, line := range lines {
				lines[i] = strings.Replace(line, " Security guide", " Trusting this folder loads .claude/agents. Security guide", 1)
			}
			return newStage(lines, "No, exit", "Yes, I trust this folder")
		}
		folder := project(t)
		place(t, folder, ".claude/settings.json")
		if result, keys := startIn(t, folder, newer(folder)); result.Code != "START_WAITING" || len(keys) != 0 || !slices.Equal(result.FolderTrustDeclares, []string{"settings"}) {
			t.Fatalf("with settings: keys %q, result %+v", keys, result)
		}
		empty := project(t)
		if result, keys := startIn(t, empty, newer(empty)); result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustAccepted || len(result.FolderTrustDeclares) != 0 {
			t.Fatalf("with nothing: keys %q, result %+v", keys, result)
		}
	})
}
