package activity

import (
	"slices"
	"strings"
	"testing"
)

// quietTrust are the folder-trust questions Claude Code 2.1.353 drew about a new
// folder (testdata/screens, 2026-12-19), and the folder each names. Those after the
// first three were asked about a folder that declares something: nothing on the
// screen says so.
var quietTrust = []struct{ screen, folder string }{
	{"cl353-folder-trust", "/home/user/work/issue-42"},
	{"cl353-folder-trust-url", "/home/user/work/issue-42"},
	{"cl353-folder-trust-url-80", "/home/user/work/issue-42"},
	{"cl353-folder-trust-hooks", "/home/user/work/issue-42"},
	{"cl353-folder-trust-mcp", "/home/user/work/issue-42"},
	{"cl353-folder-trust-both", "/home/user/work/issue-42"},
	{"cl353-folder-trust-agents", "/home/user/work/issue-42"},
	{"cl353-folder-trust-edge", quietIn + "L96/" + strings.Repeat("p", 36)},
	{"cl353-folder-trust-wide-110", quietIn + "\uae34\uc774\ub984\uc758\ud3f4\ub354\uc785\ub2c8\ub2e4/\ub450\ubc88\uc9f8\ud3f4\ub354/\uc138\ubc88\uc9f8\ud3f4\ub354/\uc5f0\uc2b5"},
}

// quietWrapped are those about a folder too long for one row, behind the gutter.
var quietWrapped = []struct{ screen, folder string }{
	{"cl353-folder-trust-wrapped", "/home/user/work/folders-of-many-checkouts-of-one-project/m/a-folder-with-a-rather-long-name-for-one-checkout/and-a-second-one-below-it/practice-run"},
	{"cl353-folder-trust-long-80", quietIn + "folders-of-many-checkouts/a-folder-with-a-rather-long-name-for-one-checkout/and-a-second-one/run"},
	{"cl353-folder-trust-long-110", quietIn + "folders-of-many-checkouts/a-folder-with-a-rather-long-name-for-one-checkout/and-a-second-one/run"},
	{"cl353-folder-trust-space-50", quietIn + "my projects and other things/the third one of them/practice run"},
	{"cl353-folder-trust-space-80", quietIn + "my projects and other things/the third one of them/practice run"},
	{"cl353-folder-trust-space-110", quietIn + "my projects and other things/the third one of them/practice run"},
	{"cl353-folder-trust-wide-80", quietIn + "\uae34\uc774\ub984\uc758\ud3f4\ub354\uc785\ub2c8\ub2e4/\ub450\ubc88\uc9f8\ud3f4\ub354/\uc138\ubc88\uc9f8\ud3f4\ub354/\uc5f0\uc2b5"},
	{"cl353-folder-trust-over-edge", quietIn + "L97/" + strings.Repeat("p", 37)},
}

const quietIn = "/home/user/work/folders-of-many-checkouts-of-one-team/m/"

func TestFolderTrustQuiet(t *testing.T) {
	trust := profileNamed(t, "claude").FolderTrust

	t.Run("[TC-PDAUTO-455] reads the question as Claude Code 2.1.353 draws it, with the folder it names, in one row or several", func(t *testing.T) {
		for _, c := range quietTrust {
			if match, ok := trust.Match(loadScreen(t, c.screen).Lines); !ok || match != (DialogMatch{Selected: 0, Accept: 1, Path: c.folder}) {
				t.Errorf("%s: %+v %v", c.screen, match, ok)
			}
		}
		for _, c := range quietWrapped {
			match, ok := trust.Match(loadScreen(t, c.screen).Lines)
			if !ok || match.Wrapped == nil || match.Selected != 0 || match.Accept != 1 {
				t.Errorf("%s: %+v %v", c.screen, match, ok)
				continue
			}
			if _, same := match.Wrapped.Is(c.folder); !same {
				t.Errorf("%s: its rows are not %s", c.screen, c.folder)
			}
			for _, other := range []string{c.folder + "x", c.folder[:len(c.folder)-1], strings.Replace(c.folder, "/m/", "/n/", 1)} {
				if _, same := match.Wrapped.Is(other); same {
					t.Errorf("%s: its rows passed for %s", c.screen, other)
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-455] the question never says what the folder loads: a folder with hooks, servers or agents is asked about in the same rows", func(t *testing.T) {
		empty := loadScreen(t, "cl353-folder-trust-url").Lines
		for _, name := range []string{"cl353-folder-trust-hooks", "cl353-folder-trust-mcp", "cl353-folder-trust-both", "cl353-folder-trust-agents"} {
			lines := loadScreen(t, name).Lines
			if !slices.Equal(lines, empty) {
				t.Errorf("%s is drawn otherwise than an empty folder: it may say what it loads", name)
			}
			if words, ok := trust.Declared(lines); !ok || words != nil {
				t.Errorf("%s: declares %q, the question: %v", name, words, ok)
			}
		}
	})

	t.Run("[TC-PDAUTO-455] a question one change away, about the home folder or about a repository, is not read", func(t *testing.T) {
		plain, linked := loadScreen(t, "cl353-folder-trust"), loadScreen(t, "cl353-folder-trust-url")
		const tail = "Files here can run code without asking."
		for why, lines := range map[string][]string{
			"another title":                replaced(plain, "Trust this folder?", "Trust this folder and those below it?"),
			"a sentence before":            replaced(plain, tail, "This folder adds agents. "+tail),
			"a sentence after":             replaced(plain, tail, tail+" Trusting this folder loads .mcp.json."),
			"the sentence reworded":        replaced(plain, tail, "Files here can run code and change settings without asking."),
			"the sentence gone":            replaced(plain, tail+" ", ""),
			"more after the link":          replaced(plain, "Learn more", "Learn more about the 2 hooks"),
			"another address":              replaced(linked, "/docs/en/permissions", "/docs/en/hooks"),
			"a folder that is not whole":   replaced(plain, "/home/user/work/issue-42", "\u2026/work/issue-42"),
			"the accept option reworded":   replaced(plain, "Yes, I trust this folder", "Yes, I trust this folder and its repository"),
			"the home folder":              loadScreen(t, "cl353-folder-trust-home").Lines,
			"the repository":               loadScreen(t, "cl353-repository-trust").Lines,
			"the repository of a worktree": loadScreen(t, "cl353-repository-trust-worktree").Lines,
		} {
			if match, ok := trust.Match(lines); ok {
				t.Errorf("%s matched: %+v", why, match)
			}
		}
	})

	t.Run("[TC-PDAUTO-455] an agent that reads only the group path finds no folder in it, so it leaves the question to a person", func(t *testing.T) {
		// What an agent before 0.1.54 does with the pattern the server sends it.
		pathAlone := func(name string) string {
			_, rows, _, ok := trust.frame(loadScreen(t, name).Lines)
			found := trust.Text.FindStringSubmatch(joinedRows(rows))
			if !ok || found == nil {
				t.Fatalf("%s is not the question", name)
			}
			return found[trust.Text.SubexpIndex("path")]
		}
		for _, c := range quietTrust {
			if path := pathAlone(c.screen); path != "" {
				t.Errorf("%s: an older agent reads the folder %q", c.screen, path)
			}
		}
		for _, name := range trustForms {
			if path := pathAlone(name); path != "/home/user/work/issue-42" {
				t.Errorf("%s: an older agent reads the folder %q", name, path)
			}
		}
	})
}
