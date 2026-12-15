//go:build !windows

package agent

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/fs"
)

// ownFilesFixture lays out a home that holds the agent's config file and state
// folder, an ordinary file beside them, and the symlinks that point at them.
func ownFilesFixture(t *testing.T) (home, config, state string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	home = filepath.Join(root, "home")
	config = filepath.Join(home, ".config", "pdmux", "agent.json")
	state = filepath.Join(home, ".local", "state", "pdmux")
	write(t, config, "TOKEN-IN-CONFIG\n")
	write(t, filepath.Join(state, "ledger.json"), "STATE-CONTENT\n")
	write(t, filepath.Join(home, "notes.md"), "ordinary\n")
	link := func(target, name string) {
		if err := os.Symlink(target, filepath.Join(home, name)); err != nil {
			t.Fatal(err)
		}
	}
	link(filepath.Join(".config", "pdmux", "agent.json"), "cfg-link")
	link(filepath.Join(".local", "state", "pdmux"), "state-link")
	link(filepath.Join(".config", "pdmux"), "dir-link")
	t.Cleanup(func() { fs.Protect(fs.Protection{}) })
	protectOwnFiles(config, state)
	return home, config, state
}

func TestOwnFilesAreNotReadable(t *testing.T) {
	t.Run("[TC-PDAGENT-318] the home root refuses the config file and the state folder, also through a symlink", func(t *testing.T) {
		home, _, _ := ownFilesFixture(t)
		for _, name := range []string{
			".config/pdmux/agent.json", "cfg-link", "dir-link/agent.json",
			".local/state/pdmux/ledger.json", "state-link/ledger.json",
		} {
			if file := readFile(home, nil, name, false); file.Error == nil || len(file.Lines) != 0 {
				t.Errorf("readFile(%q) = %+v, want refused", name, file)
			}
			if chunk := chunkFile(home, nil, name, 0, 0, false); chunk.Error == nil || chunk.Data != "" {
				t.Errorf("chunkFile(%q) = %+v, want refused", name, chunk)
			}
		}
		// The fence must not swallow the neighbours: an ordinary file still reads.
		if file := readFile(home, nil, "notes.md", false); file.Error != nil || len(file.Lines) != 1 {
			t.Errorf("readFile(notes.md) = %+v, want the file", file)
		}
		if chunk := chunkFile(home, nil, "notes.md", 0, 0, false); chunk.Error != nil || chunk.Data == "" {
			t.Errorf("chunkFile(notes.md) = %+v, want the bytes", chunk)
		}
	})

	t.Run("[TC-PDAGENT-319] the temporary root refuses them too, also through a symlink and a hard link", func(t *testing.T) {
		home, config, state := ownFilesFixture(t)
		// The temporary root is the folder that holds the home, so every path is also a temp path.
		root := filepath.Dir(home)
		temp := fs.NewTemp([]string{root}, uint32(os.Geteuid()), nil)
		if temp == nil {
			t.Fatal("no temporary root")
		}
		hard := filepath.Join(root, "hard.json")
		if err := os.Link(config, hard); err != nil {
			t.Skipf("hard links are not available here: %v", err)
		}
		for _, name := range []string{
			config, filepath.Join(home, "cfg-link"), filepath.Join(home, "dir-link", "agent.json"),
			filepath.Join(state, "ledger.json"), filepath.Join(home, "state-link", "ledger.json"), hard,
		} {
			if file := temp.Read(name); file.Error == nil || len(file.Lines) != 0 {
				t.Errorf("Temp.Read(%q) = %+v, want refused", name, file)
			}
			if chunk := temp.Chunk(name, 0, 0); chunk.Error == nil || chunk.Data != "" {
				t.Errorf("Temp.Chunk(%q) = %+v, want refused", name, chunk)
			}
		}
		if file := temp.Read(filepath.Join(home, "notes.md")); file.Error != nil || len(file.Lines) != 1 {
			t.Errorf("Temp.Read(notes.md) = %+v, want the file", file)
		}
	})

	t.Run("[TC-PDAGENT-320] a hard link to the config file under the home is refused by identity", func(t *testing.T) {
		home, config, _ := ownFilesFixture(t)
		if err := os.Link(config, filepath.Join(home, "hard.json")); err != nil {
			t.Skipf("hard links are not available here: %v", err)
		}
		if file := readFile(home, nil, "hard.json", false); file.Error == nil || len(file.Lines) != 0 {
			t.Errorf("readFile(hard.json) = %+v, want refused", file)
		}
		if chunk := chunkFile(home, nil, "hard.json", 0, 0, false); chunk.Error == nil || chunk.Data != "" {
			t.Errorf("chunkFile(hard.json) = %+v, want refused", chunk)
		}
	})
}

func TestOwnFilesWiring(t *testing.T) {
	t.Run("[TC-PDAGENT-323] building the agent protects its own config (made absolute) and state folder", func(t *testing.T) {
		root, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		state := filepath.Join(root, "state")
		config := filepath.Join(root, "conf", "agent.json")
		write(t, config, "TOKEN\n")
		write(t, filepath.Join(state, "ledger.json"), "STATE\n")
		write(t, filepath.Join(root, "notes.md"), "ordinary\n")
		t.Setenv("PDMUX_STATE_DIR", state)
		t.Cleanup(func() { fs.Protect(fs.Protection{}) })
		fs.Protect(fs.Protection{})
		// A relative path, as `--config conf/agent.json` would be given from the launch folder.
		here, _ := os.Getwd()
		if err := os.Chdir(root); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chdir(here) })
		New(Options{URL: "ws://127.0.0.1:1/agent/ws", Token: "t", ConfigPath: filepath.Join("conf", "agent.json")})
		if err := os.Chdir(here); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{config, filepath.Join(state, "ledger.json")} {
			if file := readFile(root, nil, mustRel(t, root, name), false); file.Error == nil || len(file.Lines) != 0 {
				t.Errorf("readFile(%s) = %+v, want refused", name, file)
			}
		}
		if file := readFile(root, nil, "notes.md", false); file.Error != nil {
			t.Errorf("an ordinary file was refused: %v", *file.Error)
		}
	})
}

func mustRel(t *testing.T, base, path string) string {
	t.Helper()
	rel, err := filepath.Rel(base, path)
	if err != nil {
		t.Fatal(err)
	}
	return rel
}

func TestUserConfigFolderIsProtected(t *testing.T) {
	t.Run("[TC-PDAGENT-344] another config file in the per-user config folder is refused", func(t *testing.T) {
		root, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		home := filepath.Join(root, "home")
		t.Setenv("HOME", home)
		t.Setenv("USERPROFILE", home)
		// This run's config is elsewhere; the per-user folder holds another instance's.
		runConfig := filepath.Join(root, "run", "agent.json")
		sibling := filepath.Join(filepath.Dir(config.UserConfigPath(home)), "agent-two.json")
		write(t, runConfig, "TOKEN-RUN\n")
		write(t, sibling, "TOKEN-TWO\n")
		write(t, filepath.Join(home, "notes.md"), "ordinary\n")
		protectOwnFiles(runConfig, filepath.Join(root, "state"))
		t.Cleanup(func() { fs.Protect(fs.Protection{}) })
		for _, name := range []string{"agent-two.json"} {
			_ = name
			handle, err := os.Open(sibling)
			if err != nil {
				t.Fatal(err)
			}
			if !fs.Refused(handle) {
				t.Error("a config file in the per-user config folder was handed out")
			}
			handle.Close()
		}
		ordinary, err := os.Open(filepath.Join(home, "notes.md"))
		if err != nil {
			t.Fatal(err)
		}
		defer ordinary.Close()
		if fs.Refused(ordinary) {
			t.Error("an ordinary file was refused")
		}
	})
}
