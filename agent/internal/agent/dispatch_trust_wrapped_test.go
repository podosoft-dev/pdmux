package agent

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

// drawnFolder is folder as Claude Code 2.1.347 draws it in a question of 100
// columns: broken at a space when the next word does not fit (the space is not
// drawn), and inside a word wider than a row, one column early when a wide
// character does not fit. TestDrawnFolder holds it against the recorded ones.
func drawnFolder(folder string) []string { return drawnFolderAt(folder, 98) }

// drawnFolderAt is the rows of folder in width columns.
func drawnFolderAt(folder string, width int) []string {
	rows := []string{""}
	last := func() *string { return &rows[len(rows)-1] }
	for i, word := range strings.Split(folder, " ") {
		if i > 0 {
			if ansi.StringWidth(*last())+1+ansi.StringWidth(word) <= width {
				*last() += " "
			} else {
				rows = append(rows, "")
			}
		}
		for _, r := range word {
			if ansi.StringWidth(*last())+ansi.StringWidth(string(r)) > width {
				rows = append(rows, "")
			}
			*last() += string(r)
		}
	}
	return rows
}

// wrappedTrustStage is the recorded question, naming folder over as many rows as
// the CLI would.
func wrappedTrustStage(t *testing.T, folder string) *stage {
	t.Helper()
	lines := recordedScreen(t, "cl347-folder-trust", "\x00")
	at := slices.Index(lines, " \x00")
	if at < 0 {
		t.Fatal("no folder in the recorded question")
	}
	var rows []string
	for _, row := range drawnFolder(folder) {
		rows = append(rows, " "+row)
	}
	return newStage(slices.Replace(lines, at, at+1, rows...), "No, exit", "Yes, I trust this folder")
}

func TestDispatchStartFolderTrustWrapped(t *testing.T) {
	ctx := context.Background()
	both := startConsent{bypassWarning: true, folderTrust: true}
	const recorded = "/home/user/work/folders-of-many-checkouts-of-one-project/mai/"
	for name, folder := range map[string]string{
		"cl347-folder-trust-wrapped":       recorded + "a-folder-with-a-rather-long-name-for-one-checkout/and-a-second-one-below-it/practice",
		"cl347-folder-trust-wrapped-space": recorded + "my projects and other things/the third one of them/practice run",
		"cl347-folder-trust-wrapped-wide":  recorded + "\uae34\uc774\ub984\uc758\ud3f4\ub354\uc785\ub2c8\ub2e4/\ub450\ubc88\uc9f8\ud3f4\ub354/\uc138\ubc88\uc9f8\ud3f4\ub354/\uc5f0\uc2b5",
		"cl347-folder-trust-wrapped-edge":  recorded + strings.Repeat("p", 37) + " x",
	} {
		rows := drawnFolder(folder)
		if len(rows) != 2 || !strings.Contains(strings.Join(recordedScreen(t, name, "\x00"), "\n"), "\n "+rows[0]+"\n "+rows[1]+"\n\n") {
			t.Fatalf("%s: the CLI did not draw %q", name, rows)
		}
	}

	// start answers the question about shown, drawn as the CLI draws it, in a start in folder.
	start := func(t *testing.T, shown, folder string) (bool, []string) {
		t.Helper()
		cli := &dialogsCLI{stages: []*stage{wrappedTrustStage(t, shown)}, after: at("idle", "claude")}
		seen, err := quick().start(ctx, cli, "claude", "", "", "bypass", folder, both)
		want := "START_WAITING"
		if seen.folderTrustAccepted {
			want = "ok"
		}
		codeIs(t, err, want)
		return seen.folderTrustAccepted, cli.keysAfterStart(t)
	}
	// below is a new folder whose own name begins at column 70 of its path, and
	// goes on past the end of the row with the name that follows.
	below := func(t *testing.T, name string) string {
		t.Helper()
		dir := shortPhysicalDir(t)
		if pad := 70 - len(dir) - 2; pad > 0 {
			dir = filepath.Join(dir, strings.Repeat("d", pad))
		}
		dir = filepath.Join(dir, name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if len(drawnFolder(dir)) < 2 {
			t.Fatalf("%s is drawn in one row", dir)
		}
		return dir
	}
	const long = "a-checkout-with-a-rather-long-name-that-goes-on-in-the-next-row"
	wide := strings.Repeat("\ud3f4\ub354", 20)
	spaced := "first second third fourth fifth sixth seventh"

	t.Run("[TC-PDAUTO-444] a start accepts the question about its own folder drawn over several rows", func(t *testing.T) {
		for _, name := range []string{long, long + "/" + strings.Repeat("deeper-", 20), wide, spaced} {
			folder := below(t, name)
			if accepted, keys := start(t, folder, folder); !accepted || !slices.Equal(keys, []string{"key:down", "key:enter"}) {
				t.Errorf("%s: accepted %v, keys %q", name, accepted, keys)
			}
		}
	})

	t.Run("[TC-PDAUTO-444] a question about any other folder drawn over several rows gets no key", func(t *testing.T) {
		for _, name := range []string{long, wide, spaced} {
			folder := below(t, name)
			for why, shown := range map[string]string{
				"one letter less": folder[:len(folder)-1],
				"one letter more": folder + "x",
				"a folder below":  folder + "/sub",
				"the parent's":    filepath.Dir(folder) + "/" + strings.Repeat("y", 80),
			} {
				if accepted, keys := start(t, shown, folder); accepted || len(keys) != 0 {
					t.Errorf("%s, %s: accepted %v, keys %q", name, why, accepted, keys)
				}
			}
		}
	})

	t.Run("[TC-PDAUTO-444] a name broken over three rows is compared at both breaks at once", func(t *testing.T) {
		folder := below(t, strings.Repeat("one-long-name-", 12))
		rows := drawnFolder(folder)
		if len(rows) != 3 {
			t.Fatalf("drawn in %d rows", len(rows))
		}
		if accepted, _ := start(t, folder, folder); !accepted {
			t.Fatal("not accepted on its own")
		}
		for _, c := range []struct {
			other string
			alike bool
		}{
			{rows[0] + " " + rows[1] + " " + rows[2], true},
			{rows[0] + " " + rows[1] + rows[2], true},
			{rows[0] + rows[1] + "  " + rows[2], true},
			{rows[0] + " " + rows[1] + " " + rows[2] + "x", false},
			{rows[0] + " " + rows[1][:9] + " " + rows[1][9:] + rows[2], false},
		} {
			if err := os.Mkdir(c.other, 0o755); err != nil {
				t.Fatal(err)
			}
			if accepted, _ := start(t, folder, folder); accepted == c.alike {
				t.Errorf("%q beside it: accepted %v", c.other, accepted)
			}
			if err := os.Remove(c.other); err != nil {
				t.Fatal(err)
			}
		}
	})

	t.Run("[TC-PDAUTO-444] a folder beside which nothing can be listed is left to a person", func(t *testing.T) {
		short := filepath.Join(physicalDir(t), "in", "p")
		if err := os.MkdirAll(short, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, folder := range []string{below(t, long), short} {
			if err := os.Chmod(filepath.Dir(folder), 0o300); err != nil {
				t.Fatal(err)
			}
			defer os.Chmod(filepath.Dir(folder), 0o755)
			if _, err := os.ReadDir(filepath.Dir(folder)); err == nil {
				t.Skip("this account lists any folder")
			}
			if accepted, keys := start(t, folder, folder); accepted || len(keys) != 0 {
				t.Errorf("%s: accepted %v, keys %q", folder, accepted, keys)
			}
		}
	})

	t.Run("[TC-PDAUTO-444] while another folder is drawn the same, a person decides", func(t *testing.T) {
		for _, c := range []struct{ name, space string }{{long, " "}, {long, "  "}, {spaced, "  "}, {long, "\u00a0"}, {long, "\u3000"}} {
			folder := below(t, c.name)
			row := drawnFolder(folder)[0]
			rest := strings.TrimPrefix(folder[len(row):], " ")
			other := row + c.space + rest
			if err := os.Mkdir(other, 0o755); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(slices.Collect(trimmed(drawnFolder(other))), drawnFolder(folder)) {
				t.Fatalf("%q and %q are not drawn the same", other, folder)
			}
			if accepted, keys := start(t, folder, folder); accepted || len(keys) != 0 {
				t.Errorf("%s: accepted %v, keys %q", c.name, accepted, keys)
			}
			if err := os.Remove(other); err != nil {
				t.Fatal(err)
			}
			if accepted, _ := start(t, folder, folder); !accepted {
				t.Errorf("%s: not accepted once the other folder was gone", c.name)
			}
		}
	})
}

// A path is read without what its row ends with, so a folder whose name is the
// start's and a space is drawn like the start's.
func TestDispatchStartFolderTrustSpaceAfter(t *testing.T) {
	_, project := ownHome(t)
	ask := func(t *testing.T, shown, folder string) (bool, []string) {
		t.Helper()
		question := wrappedTrustStage
		if len(drawnFolder(shown)) == 1 {
			question = func(t *testing.T, folder string) *stage { return quietStage(t, "cl353-folder-trust", folder) }
		}
		result, keys := startIn(t, folder, question(t, shown))
		return result.FolderTrustAccepted, keys
	}
	for name, folder := range map[string]string{
		"in one row":        "p",
		"over several rows": strings.Repeat("one-long-name-", 12),
	} {
		t.Run("[TC-PDAUTO-444] a folder named as the start's and a space is not trusted for it, "+name, func(t *testing.T) {
			folder := filepath.Join(project(t), folder)
			if err := os.Mkdir(folder, 0o755); err != nil {
				t.Fatal(err)
			}
			for _, space := range []string{" ", "\t", "\u00a0", "\u3000", " \u2003 "} {
				other := folder + space
				if err := os.Mkdir(other, 0o755); err != nil {
					t.Fatal(err)
				}
				if accepted, keys := ask(t, other, folder); accepted || len(keys) != 0 {
					t.Errorf("%q beside it: accepted %v, keys %q", space, accepted, keys)
				}
				if err := os.Remove(other); err != nil {
					t.Fatal(err)
				}
			}
			// Others beside it show that they are others.
			for _, after := range []string{"2", " 2", "-", "\u200b"} {
				if err := os.Mkdir(folder+after, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			if accepted, keys := ask(t, folder, folder); !accepted || !slices.Equal(keys, []string{"key:down", "key:enter"}) {
				t.Errorf("its own question: accepted %v, keys %q", accepted, keys)
			}
		})
	}
}

// trimmed is the rows without the spaces at their ends, and no empty ones: the CLI
// draws none of them.
func trimmed(rows []string) func(func(string) bool) {
	return func(yield func(string) bool) {
		for _, row := range rows {
			if row = strings.TrimSpace(row); row != "" && !yield(row) {
				return
			}
		}
	}
}
