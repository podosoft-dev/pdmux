//go:build !windows

package fs

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestProtectionBounds(t *testing.T) {
	t.Run("[TC-PDAGENT-342] a config folder with more entries than are read refuses every regular file", func(t *testing.T) {
		l := newOwnLayout(t)
		WithoutPlace(t.Cleanup)
		WithFolderEntryLimit(4, t.Cleanup)
		dir := filepath.Dir(l.config)
		// Ten more entries: some are past the bound whatever order the folder lists them in.
		links := []string{}
		for i := 0; i < 10; i++ {
			name := filepath.Join(dir, fmt.Sprintf("extra-%02d.json", i))
			if err := os.WriteFile(name, []byte("TOKEN-X\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			hard := filepath.Join(l.home, fmt.Sprintf("hard-%02d.json", i))
			link(t, name, hard)
			links = append(links, hard)
		}
		for _, path := range links {
			if !Refused(opened(t, path)) {
				t.Errorf("%s was handed out although the folder is too big to check", path)
			}
		}
	})
}

func TestProtectionIdentity(t *testing.T) {
	t.Run("[TC-PDAGENT-344] a config file directly in the home or the temporary folder is refused by identity alone", func(t *testing.T) {
		for _, where := range []string{"home", "temp"} {
			t.Run(where, func(t *testing.T) {
				base, err := filepath.EvalSymlinks(t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				elsewhere := filepath.Join(base, "elsewhere")
				place := filepath.Join(base, "place")
				for _, dir := range []string{elsewhere, place} {
					if err := os.MkdirAll(dir, 0o755); err != nil {
						t.Fatal(err)
					}
				}
				t.Setenv("HOME", elsewhere)
				t.Setenv("TMPDIR", elsewhere)
				if where == "home" {
					t.Setenv("HOME", place)
				} else {
					t.Setenv("TMPDIR", place)
				}
				config := filepath.Join(place, "agent.json")
				ordinary := filepath.Join(place, "notes.md")
				for path, text := range map[string]string{config: "TOKEN\n", ordinary: "ordinary\n"} {
					if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				hard := filepath.Join(elsewhere, "hard.json")
				link(t, config, hard)
				Protect(Protection{ConfigPath: config, ConfigDirs: []string{place}})
				t.Cleanup(func() { Protect(Protection{}) })
				WithoutPlace(t.Cleanup)
				if !Refused(opened(t, hard)) {
					t.Error("a hard link to a config file in a broad folder was handed out")
				}
				if Refused(opened(t, ordinary)) {
					t.Error("the broad folder's other files were refused")
				}
			})
		}
	})

	t.Run("[TC-PDAGENT-345] a handle that cannot be examined is refused", func(t *testing.T) {
		l := newOwnLayout(t)
		file := opened(t, l.notes)
		if Refused(file) {
			t.Fatal("an ordinary file was refused")
		}
		if err := file.Close(); err != nil {
			t.Fatal(err)
		}
		if !Refused(file) {
			t.Error("a handle whose stat fails was handed out")
		}
	})
}
