package agent

import (
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

// quietStage is the question of Claude Code 2.1.353 about folder in a terminal of
// 100 columns: in one row, or behind a gutter when the folder is wider than 96
// columns. TestDispatchStartFolderTrustQuiet holds it against the recorded ones.
func quietStage(t *testing.T, screen, folder string) *stage {
	t.Helper()
	lines := recordedScreen(t, screen, "\x00")
	at := slices.Index(lines, " \x00")
	if at < 0 {
		t.Fatal("no folder in the recorded question")
	}
	return newStage(slices.Replace(lines, at, at+1, quietRows(folder)...), "No, exit", "Yes, I trust this folder")
}

func quietRows(folder string) []string {
	const width = 96
	if ansi.StringWidth(folder) <= width {
		return []string{" " + folder}
	}
	var rows []string
	for _, row := range drawnFolderAt(folder, width) {
		rows = append(rows, " \u2502 "+row)
	}
	return rows
}

func TestDispatchStartFolderTrustQuiet(t *testing.T) {
	home := physicalDir(t)
	t.Setenv("HOME", home)
	const team = "/home/user/work/folders-of-many-checkouts-of-one-team/m/"
	for screen, folder := range map[string]string{
		"cl353-folder-trust-edge":      team + "L96/" + strings.Repeat("p", 36),
		"cl353-folder-trust-over-edge": team + "L97/" + strings.Repeat("p", 37),
	} {
		if rows := strings.Join(quietRows(folder), "\n"); !strings.Contains(strings.Join(recordedScreen(t, screen, "\x00"), "\n"), "\n"+rows+"\n\n") {
			t.Fatalf("%s: the CLI did not draw %q", screen, rows)
		}
	}
	// project is a new folder below the home folder, and the one above it.
	project := func(t *testing.T) (string, string) {
		t.Helper()
		above, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		place(t, above, "p/")
		return above, filepath.Join(above, "p")
	}

	t.Run("[TC-PDAUTO-455] a start answers the question of Claude Code 2.1.353 about its own folder, when there is nothing to load", func(t *testing.T) {
		for _, screen := range []string{"cl353-folder-trust", "cl353-folder-trust-url", "cl353-folder-trust-url-80"} {
			_, folder := project(t)
			result, keys := startIn(t, folder, quietStage(t, screen, folder), warningStage(t))
			if result.Code != "ok" || !result.FolderTrustAccepted || !result.BypassWarningAccepted || !slices.Equal(keys, []string{"key:down", "key:enter", "key:down", "key:enter"}) {
				t.Errorf("%s: keys %q, result %+v", screen, keys, result)
			}
		}
		for _, name := range []string{strings.Repeat("a-long-name-", 12), "some words of a name " + strings.Repeat("and more of them ", 8) + "end"} {
			_, folder := project(t)
			place(t, folder, name+"/")
			folder = filepath.Join(folder, name)
			if len(quietRows(folder)) < 2 {
				t.Fatalf("%s is drawn in one row", folder)
			}
			if result, keys := startIn(t, folder, quietStage(t, "cl353-folder-trust", folder)); !result.FolderTrustAccepted || len(keys) != 2 {
				t.Errorf("over several rows: keys %q, result %+v", keys, result)
			}
		}
	})

	t.Run("[TC-PDAUTO-455] what the question does not say the agent finds in the folder, above it and below it, and then a person decides", func(t *testing.T) {
		for _, c := range []struct {
			name, file string
			want       []string
		}{
			{"settings", "p/.claude/settings.json", []string{"settings"}},
			{"local settings", "p/.claude/settings.local.json", []string{"settings"}},
			{"servers", "p/.mcp.json", []string{"mcp"}},
			{"agents", "p/.claude/agents/x.md", []string{"settings"}},
			{"settings above", ".claude/settings.json", []string{"settings"}},
			{"servers above", ".mcp.json", []string{"mcp"}},
			// Each of these the older question named about a folder above, and this one does not.
			{"agents above", ".claude/agents/x.md", []string{"settings"}},
			{"skills above", ".claude/skills/x/SKILL.md", []string{"settings"}},
			{"commands above", ".claude/commands/x.md", []string{"settings"}},
			{"workflows above", ".claude/workflows/x.js", []string{"settings"}},
			{"settings below", "p/c/.claude/settings.json", []string{"settings"}},
		} {
			above, folder := project(t)
			place(t, above, c.file)
			result, keys := startIn(t, folder, quietStage(t, "cl353-folder-trust", folder), warningStage(t))
			if result.Code != "START_WAITING" || len(keys) != 0 || result.FolderTrustAccepted || !slices.Equal(result.FolderTrustDeclares, c.want) {
				t.Errorf("%s: keys %q, result %+v", c.name, keys, result)
			}
		}
		// The account's own agents and skills are not the project's.
		place(t, home, ".claude/agents/x.md", "work/p/")
		folder := filepath.Join(home, "work", "p")
		if result, keys := startIn(t, folder, quietStage(t, "cl353-folder-trust", folder)); !result.FolderTrustAccepted || len(keys) != 2 {
			t.Errorf("the account's agents: keys %q, result %+v", keys, result)
		}
	})

	t.Run("[TC-PDAUTO-455] the question about another folder, the home folder or a repository gets no key", func(t *testing.T) {
		_, folder := project(t)
		place(t, folder, ".git/HEAD")
		for why, stage := range map[string]*stage{
			"another folder":       quietStage(t, "cl353-folder-trust", folder+"x"),
			"the folder above":     quietStage(t, "cl353-folder-trust", filepath.Dir(folder)),
			"another, longer one":  quietStage(t, "cl353-folder-trust", folder+"/"+strings.Repeat("y", 120)),
			"the home folder":      trustQuestion(t, "cl353-folder-trust-home", folder),
			"a repository":         newStage(recordedScreen(t, "cl353-repository-trust", folder), "No, exit", "Yes, I trust this repository"),
			"a worktree's own one": newStage(recordedScreen(t, "cl353-repository-trust-worktree", folder), "No, exit", "Yes, I trust this repository"),
		} {
			if result, keys := startIn(t, folder, stage); result.Code != "START_WAITING" || result.FolderTrustAccepted || len(keys) != 0 {
				t.Errorf("%s: keys %q, result %+v", why, keys, result)
			}
		}
	})
}
