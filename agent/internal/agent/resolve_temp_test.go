//go:build !windows

package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/fs"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

func tempResolverFixture(t *testing.T) (r PathResolver, root, home string) {
	t.Helper()
	// A private temporary folder with the home INSIDE it, so a path can be in both.
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	home = filepath.Join(root, "home")
	work := filepath.Join(home, "proj")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	r = PathResolver{
		Home: home,
		Temp: fs.NewTemp([]string{root}, uint32(os.Geteuid()), nil),
		Tmux: func(context.Context, ...string) sys.Result {
			return sys.Result{Stdout: "$3\t" + work + "\t" + work + "\n"}
		},
	}
	return r, root, home
}

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestResolveTempFiles(t *testing.T) {
	ctx := context.Background()

	t.Run("[TC-PDAGENT-177] an absolute temp path answers in `temp` with `file` null", func(t *testing.T) {
		r, root, _ := tempResolverFixture(t)
		scratch := filepath.Join(root, "s", "notes.md")
		write(t, scratch, "x")
		entries, _ := r.Resolve(ctx, "$3", []string{scratch, filepath.Join(root, "s", "missing.md"), "s/notes.md"})
		if entries[0].File != nil || entries[0].Temp == nil || *entries[0].Temp != scratch {
			t.Errorf("entry 0 = %+v, want temp %q and no file", entries[0], scratch)
		}
		if entries[1].File != nil || entries[1].Temp != nil {
			t.Errorf("a missing file = %+v, want both null", entries[1])
		}
		// A relative path is never a temp path, whatever the session's folder is.
		if entries[2].File != nil || entries[2].Temp != nil {
			t.Errorf("a relative path = %+v, want both null", entries[2])
		}
	})

	t.Run("[TC-PDAGENT-177] the setting off answers exactly as before: null", func(t *testing.T) {
		r, root, _ := tempResolverFixture(t)
		scratch := filepath.Join(root, "s", "notes.md")
		write(t, scratch, "x")
		r.Temp = nil
		entries, _ := r.Resolve(ctx, "$3", []string{scratch})
		if entries[0].File != nil || entries[0].Temp != nil {
			t.Errorf("with the setting off the entry = %+v, want both null", entries[0])
		}
		// And the key in the config file that turns it off is read.
		resolved := config.Resolve(config.Input{
			Env:        map[string]string{},
			Candidates: []string{"/cfg"},
			ReadFile: func(string) (string, bool) {
				return `{"server":"https://x.example","token":"t","tempFiles":false}`, true
			},
		})
		if !resolved.TempFilesOff {
			t.Error(`"tempFiles": false did not turn the feature off`)
		}
		on := config.Resolve(config.Input{
			Env:        map[string]string{},
			Candidates: []string{"/cfg"},
			ReadFile:   func(string) (string, bool) { return `{"server":"https://x.example","token":"t"}`, true },
		})
		if on.TempFilesOff {
			t.Error("the feature is off by default; it must be on when the key is absent")
		}
		bad := config.Resolve(config.Input{
			Env:        map[string]string{},
			Candidates: []string{"/cfg"},
			ReadFile: func(string) (string, bool) {
				return `{"server":"https://x.example","token":"t","tempFiles":"no"}`, true
			},
		})
		if !bad.TempFilesOff || len(bad.Warnings) == 0 {
			t.Errorf("a non-boolean must turn it off and warn: %+v", bad)
		}
	})

	t.Run("[TC-PDAGENT-178] a path inside the home is decided by the home alone, though the home is inside the temp root", func(t *testing.T) {
		r, root, home := tempResolverFixture(t)
		inHome := filepath.Join(home, "proj", "a.md")
		write(t, inHome, "a")
		missing := filepath.Join(home, "proj", "gone.md")
		// A name the home's own rules refuse (a leading tilde is not an address) that the temp rules would accept.
		spaced := filepath.Join(home, "~tilde.md")
		write(t, spaced, "s")
		entries, _ := r.Resolve(ctx, "$3", []string{inHome, missing, spaced})
		if entries[2].File != nil || entries[2].Temp != nil {
			t.Errorf("a name the home refuses = %+v, want both null: the temp rules must not get a second say", entries[2])
		}
		if entries[0].File == nil || *entries[0].File != "proj/a.md" || entries[0].Temp != nil {
			t.Errorf("a file in the home = %+v, want file proj/a.md and no temp", entries[0])
		}
		if entries[1].File != nil || entries[1].Temp != nil {
			t.Errorf("a missing file in the home = %+v, want both null, never the temp rules", entries[1])
		}
		// Outside the home but inside the root it is a temp path.
		outside := filepath.Join(root, "s", "b.md")
		write(t, outside, "b")
		if got, _ := r.Resolve(ctx, "$3", []string{outside}); got[0].Temp == nil {
			t.Errorf("a file beside the home = %+v, want temp", got[0])
		}
	})

	t.Run("[TC-PDAGENT-178] a temp read of a path inside the home is refused, though the home is under the temp root", func(t *testing.T) {
		r, _, home := tempResolverFixture(t)
		inHome := filepath.Join(home, "proj", "a.md")
		write(t, inHome, "a")
		if read := readFile(home, r.Temp, inHome, true); read.Error == nil || len(read.Lines) != 0 {
			t.Errorf("readFile(temp) of a home file = %+v, want refused", read)
		}
		if chunk := chunkFile(home, r.Temp, inHome, 0, 0, true); chunk.Error == nil || chunk.Data != "" {
			t.Errorf("chunkFile(temp) of a home file = %+v, want refused", chunk)
		}
	})

	t.Run("[TC-PDAGENT-178] an unknown session answers null for a temp path as for every path", func(t *testing.T) {
		r, root, _ := tempResolverFixture(t)
		scratch := filepath.Join(root, "s", "notes.md")
		write(t, scratch, "x")
		r.Tmux = func(context.Context, ...string) sys.Result {
			return sys.Result{Code: 1, Stderr: "can't find session: $3"}
		}
		if got, _ := r.Resolve(ctx, "$3", []string{scratch}); got[0].Temp != nil || got[0].File != nil {
			t.Errorf("an unknown session = %+v, want both null", got[0])
		}
	})

	t.Run("[TC-PDAGENT-178] a request without the `temp` field is addressed to the home", func(t *testing.T) {
		var frame protocol.FsReadFrame
		if err := json.Unmarshal([]byte(`{"type":"fsRead","requestId":"9f2c1e34-5b6a-4c7d-8e9f-0a1b2c3d4e5f","path":"proj/a.md"}`), &frame); err != nil {
			t.Fatal(err)
		}
		if frame.Temp {
			t.Fatal("an old-shape fsRead decoded as a temp request")
		}
		r, root, home := tempResolverFixture(t)
		write(t, filepath.Join(home, "proj", "a.md"), "line")
		if read := readFile(home, r.Temp, frame.Path, frame.Temp); read.Error != nil || len(read.Lines) != 1 {
			t.Errorf("the home read = %+v, want one line", read)
		}
		// A frame that says `temp` is read from the temporary folder and nowhere else, and a frame that
		// does not is never read from it.
		scratch := filepath.Join(root, "s", "t.md")
		write(t, scratch, "t")
		if read := readFile(home, r.Temp, scratch, true); read.Error != nil || len(read.Lines) != 1 {
			t.Errorf("the temp read = %+v, want one line", read)
		}
		if read := readFile(home, r.Temp, scratch, false); read.Error == nil {
			t.Errorf("an absolute path in a home request was read: %+v", read)
		}
		if read := readFile(home, nil, scratch, true); read.Error == nil {
			t.Errorf("a temp request was read with the setting off: %+v", read)
		}
		if chunk := chunkFile(home, nil, scratch, 0, 0, true); chunk.Error == nil {
			t.Errorf("a temp chunk was read with the setting off: %+v", chunk)
		}
		if chunk := chunkFile(home, r.Temp, scratch, 0, 0, true); chunk.Error != nil || chunk.Data == "" {
			t.Errorf("the temp chunk = %+v", chunk)
		}
	})
}
