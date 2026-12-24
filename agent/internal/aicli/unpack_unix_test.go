//go:build linux || darwin

package aicli

import (
	"archive/tar"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func textFile(name, text string) tar.Header {
	return tar.Header{Typeflag: tar.TypeReg, Name: name, Mode: 0o644, Linkname: text}
}

// codexArchive is a Codex that says 0.180.0.
func codexArchive(t *testing.T) []byte {
	return archiveOf(t, tar.Header{Typeflag: tar.TypeReg, Name: "bin/codex", Mode: 0o755, Linkname: string(cli("0.180.0"))})
}

func TestUnpack(t *testing.T) {
	file := textFile
	link := func(name, to string) tar.Header {
		return tar.Header{Typeflag: tar.TypeSymlink, Name: name, Linkname: to}
	}
	try := func(t *testing.T, limit int64, entries ...tar.Header) (string, string) {
		t.Helper()
		around := t.TempDir()
		into := filepath.Join(around, "into")
		_ = os.Mkdir(into, 0o755)
		archive := filepath.Join(around, "archive")
		if err := os.WriteFile(archive, archiveOf(t, entries...), 0o600); err != nil {
			t.Fatal(err)
		}
		err := unpack(t.Context(), archive, into, limit)
		if got := slices.DeleteFunc(filesIn(t, around), func(name string) bool { return strings.HasPrefix(name, "into/") }); !slices.Equal(got, []string{"archive", "into"}) {
			t.Errorf("around the folder is %q", got)
		}
		if err == nil {
			return into, ""
		}
		return into, codeOf(err)
	}

	t.Run("[TC-PDAGENT-567] files, folders and links inside are laid down, and of a mode only whether it is a program", func(t *testing.T) {
		into, code := try(t, 100,
			tar.Header{Typeflag: tar.TypeDir, Name: "./", Mode: 0o700},
			tar.Header{Typeflag: tar.TypeReg, Name: "./bin/run", Mode: 0o6555, Linkname: "program"},
			tar.Header{Typeflag: tar.TypeDir, Name: "lib/", Mode: 0o000},
			file("lib/a", "text"), link("lib/b", "a"), link("up", "lib/../bin/run"))
		if code != "" {
			t.Fatal(code)
		}
		if got := filesIn(t, into); !slices.Equal(got, []string{"bin", "bin/run", "lib", "lib/a", "lib/b -> a", "up -> lib/../bin/run"}) {
			t.Errorf("there is %q", got)
		}
		for name, want := range map[string]os.FileMode{"bin/run": 0o755, "lib/a": 0o644, "lib": 0o755 | os.ModeDir} {
			if info, err := os.Stat(filepath.Join(into, name)); err != nil || info.Mode() != want {
				t.Errorf("%s: %v %v", name, info.Mode(), err)
			}
		}
	})

	for name, entries := range map[string][]tar.Header{
		"a name that climbs":                   {file("../out", "x")},
		"a name that climbs in the middle":     {file("a/../../out", "x")},
		"a name that climbs and comes back":    {file("a/../b", "x")},
		"a name with a line break":             {file("a\nb", "x")},
		"an absolute name":                     {file("/tmp/pdmux-aicli-out", "x")},
		"a link that climbs":                   {link("a", "../out")},
		"an absolute link":                     {link("a", "/etc/passwd")},
		"a file through a link that climbs":    {link("a", ".."), file("a/out", "x")},
		"a link that leads out by another one": {tar.Header{Typeflag: tar.TypeDir, Name: "p/q", Mode: 0o755}, tar.Header{Typeflag: tar.TypeDir, Name: "a", Mode: 0o755}, link("p/q/d", "../../a"), link("y", "p/q/d/../..")},
		"a link to nothing":                    {link("a", "b")},
		"a hard link":                          {file("a", "x"), {Typeflag: tar.TypeLink, Name: "b", Linkname: "a"}},
		"a device":                             {{Typeflag: tar.TypeChar, Name: "null", Devmajor: 1, Devminor: 3}},
		"a pipe":                               {{Typeflag: tar.TypeFifo, Name: "pipe"}},
		"a name that is there twice":           {file("a", "x"), file("a", "y")},
		"more than it may take":                {file("a", strings.Repeat("x", 60)), file("b", strings.Repeat("x", 60))},
	} {
		t.Run("[TC-PDAGENT-567] refused: "+name, func(t *testing.T) {
			if _, code := try(t, 100, entries...); code != CodeArchive {
				t.Errorf("%q", code)
			}
		})
	}

	t.Run("[TC-PDAGENT-567] refused: more entries than any CLI has, though they take no room", func(t *testing.T) {
		here := tar.Header{Typeflag: tar.TypeDir, Name: "./", Mode: 0o755}
		if _, code := try(t, 100, slices.Repeat([]tar.Header{here}, entriesMax)...); code != "" {
			t.Errorf("%d are %q", entriesMax, code)
		}
		if _, code := try(t, 100, slices.Repeat([]tar.Header{here}, entriesMax+1)...); code != CodeArchive {
			t.Errorf("one more is %q", code)
		}
	})

	t.Run("[TC-PDAGENT-567] refused: a file that is no archive, and one that is cut", func(t *testing.T) {
		dir := t.TempDir()
		whole := archiveOf(t, file("a", strings.Repeat("some text ", 1000)))
		for name, content := range map[string][]byte{"none": []byte("#!/bin/sh"), "cut": whole[:len(whole)/2]} {
			into := filepath.Join(dir, name+"-into")
			_ = os.Mkdir(into, 0o755)
			_ = os.WriteFile(filepath.Join(dir, name), content, 0o600)
			if err := unpack(t.Context(), filepath.Join(dir, name), into, 1<<20); err == nil || codeOf(err) != CodeArchive {
				t.Errorf("%s: %v", name, err)
			}
		}
	})

	t.Run("[TC-PDAGENT-567] an archive that is refused installs nothing", func(t *testing.T) {
		h := newHost(t)
		h.start()
		h.give("codex failed - "+CodeArchive+" -", h.packed("codex", "0.180.0", "bin/codex", archiveOf(t, file("bin/codex", "x"), link("bin/a", "../../../../x"))))
		h.give("codex failed - "+CodeArchive+" -", h.packed("codex", "0.180.1", "bin/codex", archiveOf(t, file("bin/other", "x"))))
	})
}
