package activity

import (
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// wrappedTrust are the folder-trust questions recorded about folders too long for
// one row: the folder each names, and where the CLI broke it.
var wrappedTrust = map[string]struct {
	folder string
	breaks []Break
}{
	"cl347-folder-trust-wrapped":       {wrappedIn + "a-folder-with-a-rather-long-name-for-one-checkout/and-a-second-one-below-it/practice", []Break{{98, 98}}},
	"cl347-folder-trust-wrapped-space": {wrappedIn + "my projects and other things/the third one of them/practice run", []Break{{93, 94}}},
	"cl347-folder-trust-wrapped-wide":  {wrappedIn + "\uae34\uc774\ub984\uc758\ud3f4\ub354\uc785\ub2c8\ub2e4/\ub450\ubc88\uc9f8\ud3f4\ub354/\uc138\ubc88\uc9f8\ud3f4\ub354/\uc5f0\uc2b5", []Break{{114, 114}}},
	"cl347-folder-trust-wrapped-edge":  {wrappedIn + strings.Repeat("p", 37) + " x", []Break{{98, 99}}},
}

const wrappedIn = "/home/user/work/folders-of-many-checkouts-of-one-project/mai/"

func TestFolderTrustWrappedPath(t *testing.T) {
	trust := profileNamed(t, "claude").FolderTrust
	read := func(t *testing.T, dialog *Dialog, lines []string) *WrappedPath {
		t.Helper()
		match, ok := dialog.Match(lines)
		if !ok || match.Wrapped == nil || match.Selected != 0 || match.Accept != 1 {
			t.Fatalf("%+v %v: want the question, with a path over several rows", match, ok)
		}
		return match.Wrapped
	}

	t.Run("[TC-PDAUTO-444] the rows Claude Code drew for a long folder are that folder's, broken where it broke them", func(t *testing.T) {
		for name, c := range wrappedTrust {
			breaks, ok := read(t, trust, loadScreen(t, name).Lines).Is(c.folder)
			if !ok || !slices.Equal(breaks, c.breaks) {
				t.Errorf("%s: %v %v, want %v", name, breaks, ok, c.breaks)
			}
		}
	})

	t.Run("[TC-PDAUTO-444] one character more, less or other is another folder", func(t *testing.T) {
		for name, c := range wrappedTrust {
			path := read(t, trust, loadScreen(t, name).Lines)
			at := c.breaks[0]
			for why, folder := range map[string]string{
				"another letter":          strings.Replace(c.folder, "mai/", "man/", 1),
				"another last letter":     c.folder[:len(c.folder)-1] + "z",
				"shorter":                 c.folder[:len(c.folder)-1],
				"longer":                  c.folder + "/sub",
				"the first row":           c.folder[:at.Start],
				"two spaces at the break": c.folder[:at.Start] + "  " + c.folder[at.End:],
				"a letter at the break":   c.folder[:at.Start] + "q" + c.folder[at.End:],
				"nothing":                 "",
			} {
				if _, ok := path.Is(folder); ok {
					t.Errorf("%s: %s was taken as the folder", name, why)
				}
			}
		}
		// A row with room left was broken at a space, so without one it is another path.
		c := wrappedTrust["cl347-folder-trust-wrapped-space"]
		if _, ok := read(t, trust, loadScreen(t, "cl347-folder-trust-wrapped-space").Lines).Is(strings.Replace(c.folder, "the third", "thethird", 1)); ok {
			t.Error("a break at a space was taken as one in a name")
		}
	})

	t.Run("[TC-PDAUTO-444] rows the CLI would not draw for one path are nobody's", func(t *testing.T) {
		const name = "cl347-folder-trust-wrapped"
		folder := wrappedTrust[name].folder
		first, second := " "+folder[:98], " "+folder[98:]
		lines := loadScreen(t, name).Lines
		at := slices.Index(lines, first)
		if at < 0 || lines[at+1] != second {
			t.Fatalf("rows %q", lines[:8])
		}
		rows := func(rows ...string) []string { return slices.Replace(slices.Clone(lines), at, at+2, rows...) }
		if _, ok := read(t, trust, rows(first, second)).Is(folder); !ok {
			t.Fatal("the recorded rows are not the folder's")
		}
		for why, changed := range map[string][]string{
			"a first row that is not full": rows(first[:98], " "+folder[97:]),
			"a first row that is too long": rows(first+folder[98:99], " "+folder[99:]),
			"an empty row between":         rows(first, "", second),
			"a second row further in":      rows(first, " "+second),
			"a row in the middle not full": rows(first, second, " x"),
			"a question that is wider":     append([]string{strings.Repeat("\u2500", 120)}, rows(first, second)[1:]...),
		} {
			if _, same := read(t, trust, changed).Is(folder); same {
				t.Errorf("%s was taken as the folder", why)
			}
		}
		// Broken at a space, as the CLI breaks one, where the next word had room.
		spaced := wrappedTrust["cl347-folder-trust-wrapped-space"].folder
		early := strings.LastIndex(strings.TrimSuffix(spaced[:wrappedTrust["cl347-folder-trust-wrapped-space"].breaks[0].Start], " "), " ")
		if _, same := read(t, trust, rows(" "+spaced[:early], " "+spaced[early+1:])).Is(spaced); same {
			t.Error("a row broken although the next word fitted was taken as the folder's")
		}
	})

	t.Run("[TC-PDAUTO-444] a path behind a gutter, as Claude Code 2.1.353 draws it, is read without it", func(t *testing.T) {
		dialog, err := compileDialog("folderTrust", &protocol.AiProfileDialog{
			Top: "^\u2500{8,}$", Text: `^Trust this folder\? \x{2502} (?P<path>/.+?) Files here can run code without asking\. Learn more$`,
			Options: []string{"^No, exit$", "^Yes, I trust this folder$"}, Accept: "^Yes, I trust this folder$", Cursor: "\u276f", Footer: "^enter to confirm \u00b7 esc to cancel$",
		})
		if err != nil {
			t.Fatal(err)
		}
		const folder = "/home/user/work/folders-of-many-checkouts-of-one-project/m/a-folder-with-a-rather-long-name-for-one-checkout/and-a-second-one-below-it/practice-run"
		lines := loadScreen(t, "cl353-folder-trust-wrapped").Lines
		if breaks, ok := read(t, dialog, lines).Is(folder); !ok || !reflect.DeepEqual(breaks, []Break{{106, 106}}) {
			t.Fatalf("%v %v", breaks, ok)
		}
		// A second row without the gutter is not a row of the path.
		if _, ok := read(t, dialog, replaced(Screen{Lines: lines}, " \u2502 ut/", "   ut/")).Is(folder); ok {
			t.Fatal("a row without the gutter was taken as the path's")
		}
	})
}
