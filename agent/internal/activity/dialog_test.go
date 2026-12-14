package activity

import (
	"slices"
	"strings"
	"testing"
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
		// A folder that declares hooks adds a warning about them: trusting it would also run them,
		// which the consent does not cover.
		if match, ok := trust.Match(loadScreen(t, "cl-folder-trust-hooks").Lines); ok {
			t.Fatalf("the question about a folder with hooks matched: %+v", match)
		}
		// The old question (Codex's, and Claude Code's before) has no folder at all.
		if _, ok := trust.Match([]string{"─────────", " Do you trust the files in this folder?", " ❯ No, exit", "   Yes, I trust this folder", " enter to confirm · esc to cancel"}); ok {
			t.Fatal("a question without a folder matched")
		}
	})
}
