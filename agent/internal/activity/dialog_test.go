package activity

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// replaced is the screen with one row's text replaced, wherever it is.
func replaced(screen Screen, from, to string) []string {
	lines := slices.Clone(screen.Lines)
	for i, line := range lines {
		lines[i] = strings.Replace(line, from, to, 1)
	}
	return lines
}

func TestBypassWarningDialog(t *testing.T) {
	warning := profileNamed(t, "claude").BypassWarning
	if warning == nil {
		t.Fatal("the claude profile has no bypass warning")
	}

	t.Run("[TC-PDAUTO-048] matches the warning as Claude Code 2.1.346 drew it, wide and narrow, by what the option says", func(t *testing.T) {
		for _, name := range []string{"cl-bypass-warning", "cl50-bypass-warning"} {
			match, ok := warning.Match(loadScreen(t, name).Lines)
			if !ok || match != (DialogMatch{Selected: 0, Accept: 1}) {
				t.Fatalf("%s: %+v %v", name, match, ok)
			}
		}
		// The cursor already on the option to choose.
		moved := loadScreen(t, "cl50-bypass-warning")
		lines := replaced(moved, "❯ No, exit", "  No, exit")
		lines = replaced(Screen{Lines: lines}, "  Yes, I accept", "❯ Yes, I accept")
		if match, ok := warning.Match(lines); !ok || match != (DialogMatch{Selected: 1, Accept: 1}) {
			t.Fatalf("moved: %+v %v", match, ok)
		}
	})

	t.Run("[TC-PDAUTO-048] does not match a reworded warning", func(t *testing.T) {
		screen := loadScreen(t, "cl50-bypass-warning")
		for _, change := range [][2]string{
			{"accept all responsibility", "accept no responsibility"},
			{"Yes, I accept", "Yes, I accept and more"},
			{"No, exit", "No, keep asking"},
			{"esc to cancel", "esc to go back"},
			{"https://code.claude.com/docs/en/security", "https://example.com/docs"},
		} {
			if match, ok := warning.Match(replaced(screen, change[0], change[1])); ok {
				t.Fatalf("%q -> %q matched: %+v", change[0], change[1], match)
			}
		}
		// A row of text more or less.
		lines := slices.Insert(slices.Clone(screen.Lines), 20, "  Type yes to continue.")
		if _, ok := warning.Match(lines); ok {
			t.Fatal("an extra text row matched")
		}
	})

	t.Run("[TC-PDAUTO-048] does not match a different question, or a screen the dialog is not the bottom of", func(t *testing.T) {
		for _, name := range []string{"cl50-plan-open", "clw-waiting", "cl-start", "cx-trust"} {
			if match, ok := warning.Match(loadScreen(t, name).Lines); ok {
				t.Fatalf("%s matched: %+v", name, match)
			}
		}
		trust := []string{"─────────", " Do you trust the files in this folder?", " ❯ No, exit", "   Yes, I trust this folder", " enter to confirm · esc to cancel"}
		if _, ok := warning.Match(trust); ok {
			t.Fatal("the folder-trust question matched")
		}
		screen := loadScreen(t, "cl50-bypass-warning")
		// The warning left above a shell prompt, as a declined one leaves it.
		if _, ok := warning.Match(append(slices.Clone(screen.Lines), "user@host:~/proj$ ")); ok {
			t.Fatal("a warning above the shell prompt matched")
		}
		// Two cursors, no cursor, a third option, no top row.
		for name, lines := range map[string][]string{
			"two cursors": replaced(screen, "  Yes, I accept", "❯ Yes, I accept"),
			"no cursor":   replaced(screen, "❯ No, exit", "  No, exit"),
			"third":       slices.Insert(slices.Clone(screen.Lines), 23, "    Yes, I accept"),
			"no top":      screen.Lines[5:],
		} {
			if match, ok := warning.Match(lines); ok {
				t.Fatalf("%s matched: %+v", name, match)
			}
		}
	})

	t.Run("[TC-PDAUTO-048] the shell rows above the dialog take no part in the match", func(t *testing.T) {
		screen := loadScreen(t, "cl50-bypass-warning")
		lines := append([]string{"WARNING: Claude Code running in Bypass Permissions mode", "❯ Yes, I accept"}, screen.Lines...)
		if match, ok := warning.Match(lines); !ok || match.Accept != 1 {
			t.Fatalf("%+v %v", match, ok)
		}
	})
}

func TestFolderTrustDialog(t *testing.T) {
	trust := profileNamed(t, "claude").FolderTrust
	if trust == nil {
		t.Fatal("the claude profile has no folder-trust question")
	}

	t.Run("[TC-PDAUTO-054] matches the question as Claude Code 2.1.346 drew it, with the folder it names", func(t *testing.T) {
		screen := loadScreen(t, "cl-folder-trust")
		match, ok := trust.Match(screen.Lines)
		if !ok || match != (DialogMatch{Selected: 0, Accept: 1, Path: "/home/user/work/issue-42"}) {
			t.Fatalf("%+v %v", match, ok)
		}
		// A folder with spaces is one folder; the matcher only reads it, the dispatcher compares it.
		if match, ok := trust.Match(replaced(screen, "/home/user/work/issue-42", "/srv/a b/issue 7")); !ok || match.Path != "/srv/a b/issue 7" {
			t.Fatalf("spaces: %+v %v", match, ok)
		}
		// The bypass warning's matcher does not read this question, nor this one the warning.
		if _, ok := profileNamed(t, "claude").BypassWarning.Match(screen.Lines); ok {
			t.Fatal("the warning matched the folder-trust question")
		}
		if _, ok := trust.Match(loadScreen(t, "cl50-bypass-warning").Lines); ok {
			t.Fatal("the folder-trust question matched the warning")
		}
	})

	t.Run("[TC-PDAUTO-054] does not match a reworded question, or one that names no absolute folder", func(t *testing.T) {
		screen := loadScreen(t, "cl-folder-trust")
		for _, change := range [][2]string{
			{"one you trust?", "one you know?"},
			{"read, edit, and execute", "read and edit"},
			{"Yes, I trust this folder", "Yes, I trust all folders"},
			{"Security guide", "Security guide and more"},
			{"/home/user/work/issue-42", "issue-42"},
			{"/home/user/work/issue-42", ""},
		} {
			if match, ok := trust.Match(replaced(screen, change[0], change[1])); ok {
				t.Fatalf("%q -> %q matched: %+v", change[0], change[1], match)
			}
		}
		// A folder that declares something adds what trusting it loads: see TC-PDAGENT-293.
		if match, ok := trust.Match(loadScreen(t, "cl-folder-trust-hooks").Lines); ok {
			t.Fatalf("the question about a folder with hooks matched: %+v", match)
		}
		// The old question (Codex's, and Claude Code's before) has no folder at all.
		if _, ok := trust.Match([]string{"─────────", " Do you trust the files in this folder?", " ❯ No, exit", "   Yes, I trust this folder", " enter to confirm · esc to cancel"}); ok {
			t.Fatal("a question without a folder matched")
		}
	})
}

// Claude Code 2.1.347 adds one sentence to the question. Both known forms are
// read, each as recorded, and a form one change away from either is not: the
// start then waits for a person.
func TestFolderTrustForms(t *testing.T) {
	trust := profileNamed(t, "claude").FolderTrust
	const added = "Files here can run code and change settings without asking."

	t.Run("[TC-PDAGENT-350] reads the question as 2.1.346 and as 2.1.347 drew it, with the folder it names", func(t *testing.T) {
		for _, name := range trustForms {
			if match, ok := trust.Match(loadScreen(t, name).Lines); !ok || match != (DialogMatch{Selected: 0, Accept: 1, Path: "/home/user/work/issue-42"}) {
				t.Errorf("%s: %+v %v", name, match, ok)
			}
		}
	})

	t.Run("[TC-PDAGENT-351] does not read a question one change away from a known form", func(t *testing.T) {
		newer, older := loadScreen(t, "cl347-folder-trust"), loadScreen(t, "cl-folder-trust")
		for name, lines := range map[string][]string{
			"the sentence changed":           replaced(newer, added, "Files here can run code without asking."),
			"another sentence after it":      replaced(newer, added, added+" Plugins: lab."),
			"another sentence before it":     replaced(newer, added, "Trusting this folder loads nothing. "+added),
			"the sentence twice":             replaced(newer, added, added+" "+added),
			"the sentence after the guide":   replaced(older, " Security guide", " Security guide "+added),
			"the guide without the sentence": replaced(newer, " Security guide", ""),
			"a question reworded":            replaced(newer, "one you trust?", "one you know?"),
			"the accept option reworded":     replaced(newer, "Yes, I trust this folder", "Yes, I trust all folders"),
		} {
			if match, ok := trust.Match(lines); ok {
				t.Errorf("%s matched: %+v", name, match)
			}
		}
	})
}

// trustWordings are the folder-trust questions Claude Code 2.1.346 asks about a
// folder that declares something (testdata/screens, 2026-12-14 at 100 columns),
// and what each names.
var trustWordings = map[string][]string{
	"cl-folder-trust-settings":       {"settings"},                 // .claude/settings.json without hooks
	"cl-folder-trust-plugin":         {"settings"},                 // the same wording, for settings that enable a plugin
	"cl-folder-trust-local":          {"settings"},                 // .claude/settings.local.json without hooks
	"cl-folder-trust-hooks-settings": {"settings", "hooks"},        // hooks in .claude/settings.json
	"cl-folder-trust-hooks":          {"settings", "hooks"},        // hooks in .claude/settings.local.json, as pdmux installs its own
	"cl-folder-trust-two":            {"settings", "hooks"},        // both files, hooks in the local one
	"cl-folder-trust-two-hooks":      {"settings", "hooks"},        // both files, hooks in both
	"cl-folder-trust-mcp":            {"mcp"},                      // a .mcp.json
	"cl-folder-trust-hooks-mcp":      {"settings", "hooks", "mcp"}, // hooks in .claude/settings.json and a .mcp.json
	"cl-folder-trust-local-mcp":      {"settings", "hooks", "mcp"}, // hooks in the local file and a .mcp.json
	// Claude Code 2.1.347 (2026-12-15), which adds a sentence before the security guide.
	"cl347-folder-trust-hooks": {"settings", "hooks"}, // hooks in .claude/settings.json
	"cl347-folder-trust-mcp":   {"mcp"},               // a .mcp.json
}

// trustForms are the plain questions as each known release draws them: the
// only screens a start answers.
var trustForms = []string{"cl-folder-trust", "cl347-folder-trust"}

func TestFolderTrustWordings(t *testing.T) {
	trust := profileNamed(t, "claude").FolderTrust

	t.Run("[TC-PDAGENT-293] accepts only the plain question: no wording that names something to load matches", func(t *testing.T) {
		if _, ok := trust.Match(loadScreen(t, "cl-folder-trust").Lines); !ok {
			t.Fatal("the plain question did not match")
		}
		for name := range trustWordings {
			if match, ok := trust.Match(loadScreen(t, name).Lines); ok {
				t.Errorf("%s matched: %+v", name, match)
			}
		}
		// A wording no CLI has drawn yet that names anything at all.
		plain := loadScreen(t, "cl-folder-trust")
		for _, loads := range []string{"Trusting this folder loads .claude/agents.", "Trusting this folder loads nothing.", "Plugins: lab."} {
			if match, ok := trust.Match(replaced(plain, " Security guide", " "+loads+" Security guide")); ok {
				t.Errorf("%q matched: %+v", loads, match)
			}
		}
	})

	t.Run("[TC-PDAGENT-294] says what each wording names, from the closed list, and only for the question", func(t *testing.T) {
		for name, want := range trustWordings {
			words, ok := trust.Declared(loadScreen(t, name).Lines)
			if !ok || !slices.Equal(words, want) {
				t.Errorf("%s: %q (the question: %v), want %q", name, words, ok, want)
			}
		}
		// The plain question names nothing, and neither does a wording not known yet: the start
		// waits on that one all the same (TC-PDAGENT-293) and looks in the folder.
		plain := loadScreen(t, "cl-folder-trust")
		for _, lines := range [][]string{plain.Lines, replaced(plain, " Security guide", " Trusting this folder loads .claude/agents. Security guide")} {
			if words, ok := trust.Declared(lines); !ok || words != nil {
				t.Errorf("%q, the question: %v", words, ok)
			}
		}
		// Another dialog is not the question, whatever its text says.
		for _, name := range []string{"cl-mcp-server", "cl50-bypass-warning"} {
			if words, ok := trust.Declared(loadScreen(t, name).Lines); ok {
				t.Errorf("%s read as the folder-trust question: %q", name, words)
			}
		}
		// A profile without the patterns names nothing; the question is still the question.
		bare := *trust
		bare.Declares = nil
		if words, ok := bare.Declared(loadScreen(t, "cl-folder-trust-hooks-mcp").Lines); !ok || words != nil {
			t.Errorf("without declares: %q %v", words, ok)
		}
	})

	t.Run("[TC-PDAGENT-298] an agent that reads only the keys before declares still accepts only the plain question", func(t *testing.T) {
		// What an agent before 0.1.49 decodes from the profile the server sends it: these
		// six keys, as its protocol.AiProfileDialog had them, and nothing else.
		var sent struct {
			Profiles []struct {
				ID          string `json:"id"`
				FolderTrust *struct {
					Top     string   `json:"top"`
					Text    string   `json:"text"`
					Options []string `json:"options"`
					Accept  string   `json:"accept"`
					Cursor  string   `json:"cursor"`
					Footer  string   `json:"footer"`
				} `json:"folderTrust"`
			} `json:"profiles"`
		}
		data, err := os.ReadFile(filepath.Join("..", "protocol", "schema", "ai-profiles.json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, &sent); err != nil {
			t.Fatal(err)
		}
		var old *Dialog
		for _, profile := range sent.Profiles {
			if profile.ID == "claude" && profile.FolderTrust != nil {
				def := profile.FolderTrust
				old, err = compileDialog("folderTrust", &protocol.AiProfileDialog{Top: def.Top, Text: def.Text, Options: def.Options, Accept: def.Accept, Cursor: def.Cursor, Footer: def.Footer})
				if err != nil {
					t.Fatal(err)
				}
			}
		}
		if _, ok := old.Match(loadScreen(t, "cl-folder-trust").Lines); !ok {
			t.Fatal("the plain question did not match")
		}
		for name := range trustWordings {
			if match, ok := old.Match(loadScreen(t, name).Lines); ok {
				t.Errorf("%s matched: %+v", name, match)
			}
		}
	})
}

// TestFolderTrustPatterns reads the table the contract's test reads too
// (testdata/folder-trust-patterns.json): the two engines must agree on it.
func TestFolderTrustPatterns(t *testing.T) {
	trust := profileNamed(t, "claude").FolderTrust
	data, err := os.ReadFile(filepath.Join("testdata", "folder-trust-patterns.json"))
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Cases []struct {
			Screen   string   `json:"screen"`
			Text     string   `json:"text"`
			Accepts  bool     `json:"accepts"`
			Path     string   `json:"path"`
			PathOnly string   `json:"pathOnly"`
			Declares []string `json:"declares"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(data, &table); err != nil {
		t.Fatal(err)
	}

	t.Run("[TC-PDPROTO-045] reads every recorded question as the table says, from the rows the screen shows", func(t *testing.T) {
		if len(table.Cases) != len(trustWordings)+len(trustForms)+3 { // and three of 2.1.353's
			t.Fatalf("%d cases", len(table.Cases))
		}
		for _, entry := range table.Cases {
			lines := loadScreen(t, entry.Screen).Lines
			if _, rows, _, ok := trust.frame(lines); !ok || joinedRows(rows) != entry.Text {
				t.Errorf("%s: the rows read %q, the table has %q", entry.Screen, joinedRows(rows), entry.Text)
			}
			match, accepts := trust.Match(lines)
			words, _ := trust.Declared(lines)
			if accepts != entry.Accepts || match.Path != entry.Path+entry.PathOnly || !slices.Equal(words, entry.Declares) {
				t.Errorf("%s: accepts %v path %q declares %q", entry.Screen, accepts, match.Path, words)
			}
		}
	})
}
