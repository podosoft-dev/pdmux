package fs

import (
	"os"
	"path/filepath"
	"testing"
)

// countingRoot records every name that reached the disk.
type countingRoot struct {
	root  *os.Root
	names []string
}

func (c *countingRoot) Stat(name string) (os.FileInfo, error) {
	c.names = append(c.names, name)
	return c.root.Stat(name)
}

func (c *countingRoot) Open(name string) (*os.File, error) {
	c.names = append(c.names, name)
	return c.root.Open(name)
}

// A Korean directory and file name, escaped so the source stays ASCII.
const (
	korean = "\ud55c\uae00"
	memo   = "\uba54\ubaa8.md"
)

func TestResolve(t *testing.T) {
	dir, root := home(t)
	outside := t.TempDir()
	mustWrite(t, filepath.Join(outside, "secret.txt"), "x\n")
	if err := os.MkdirAll(filepath.Join(dir, "project", "src", korean), 0o755); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(dir, "project", "src", korean, memo), "# hi\n")
	homes := []string{dir}
	base := filepath.Join(dir, "project")

	resolve := func(base, candidate string) (string, bool) {
		return Resolve(root, homes, base, candidate)
	}

	t.Run("[TC-PDFILE-023] a relative path is read against the base and answered home-relative", func(t *testing.T) {
		for candidate, want := range map[string]string{
			"main.go":                       "project/main.go",
			"./main.go":                     "project/main.go",
			"src/../main.go":                "project/main.go",
			"../notes.txt":                  "notes.txt",
			"src/" + korean + "/" + memo:    "project/src/" + korean + "/" + memo,
			"~/notes.txt":                   "notes.txt",
			"~/project/main.go":             "project/main.go",
			filepath.Join(dir, "notes.txt"): "notes.txt",
		} {
			got, ok := resolve(base, candidate)
			if !ok || got != want {
				t.Errorf("%q: got %q %v, want %q", candidate, got, ok, want)
			}
		}
	})

	t.Run("[TC-PDFILE-024] directories, missing files, other homes and a missing base are null", func(t *testing.T) {
		for _, candidate := range []string{"src", "~", "~/project", "missing.go", "~root/.bashrc", "", "a\x00b"} {
			if got, ok := resolve(base, candidate); ok {
				t.Errorf("%q resolved to %q", candidate, got)
			}
		}
		if got, ok := resolve("", "main.go"); ok {
			t.Errorf("a relative path with no base resolved to %q", got)
		}
	})

	t.Run("[TC-PDFILE-025] outside the home is null and never reaches the disk", func(t *testing.T) {
		counting := &countingRoot{root: root}
		for _, candidate := range []string{
			filepath.Join(outside, "secret.txt"),
			"/etc/passwd",
			"../../../../../../etc/passwd",
			"src/../../../" + filepath.Base(outside) + "/secret.txt",
			dir + "/../" + filepath.Base(outside) + "/secret.txt",
		} {
			if got, ok := Resolve(counting, homes, base, candidate); ok {
				t.Errorf("%q resolved to %q", candidate, got)
			}
		}
		if len(counting.names) != 0 {
			t.Errorf("paths outside the home reached the disk: %q", counting.names)
		}
		// And an inside path does reach it, so the counter is measuring something.
		if _, ok := Resolve(counting, homes, base, "main.go"); !ok || len(counting.names) == 0 {
			t.Errorf("an inside path was not looked up: %v %q", ok, counting.names)
		}
	})

	t.Run("[TC-PDFILE-026] a symlink in the home that leaves it is null", func(t *testing.T) {
		if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(dir, "leak.txt")); err != nil {
			t.Skip("symlinks unavailable:", err)
		}
		if err := os.Symlink("../../"+filepath.Base(outside)+"/secret.txt", filepath.Join(dir, "project", "rel-leak.txt")); err != nil {
			t.Fatal(err)
		}
		for _, candidate := range []string{"~/leak.txt", "rel-leak.txt"} {
			if got, ok := resolve(base, candidate); ok {
				t.Errorf("%q followed a link out of the home to %q", candidate, got)
			}
		}
		// A relative link that stays inside is a file like any other.
		if err := os.Symlink("main.go", filepath.Join(dir, "project", "alias.go")); err != nil {
			t.Fatal(err)
		}
		if got, ok := resolve(base, "alias.go"); !ok || got != "project/alias.go" {
			t.Errorf("an inside link: got %q %v", got, ok)
		}
	})

	t.Run("[TC-PDFILE-028] a path in the home's resolved spelling is inside", func(t *testing.T) {
		alias := filepath.Join(t.TempDir(), "home-link")
		if err := os.Symlink(dir, alias); err != nil {
			t.Skip("symlinks unavailable:", err)
		}
		aliased, err := Open(alias)
		if err != nil {
			t.Fatal(err)
		}
		defer aliased.Close()
		spellings := HomeSpellings(alias)
		if len(spellings) != 2 {
			t.Fatalf("spellings of a linked home: %q", spellings)
		}
		// A working directory read from the kernel is the resolved one.
		resolved, err := filepath.EvalSymlinks(dir)
		if err != nil {
			t.Fatal(err)
		}
		got, ok := Resolve(aliased, spellings, filepath.Join(resolved, "project"), "main.go")
		if !ok || got != "project/main.go" {
			t.Errorf("got %q %v", got, ok)
		}
	})
}
