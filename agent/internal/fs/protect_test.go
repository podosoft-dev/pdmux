//go:build !windows

package fs

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// ownLayout is a home that holds the agent's config folder (this run's config and
// another instance's), its state folder (a file and a pipe) and an ordinary file.
type ownLayout struct {
	home, config, other, state, ledger, fifo, notes string
}

func newOwnLayout(t *testing.T) ownLayout {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(base, "home")
	l := ownLayout{
		home:   home,
		config: filepath.Join(home, ".config", "pdmux", "agent.json"),
		other:  filepath.Join(home, ".config", "pdmux", "agent-two.json"),
		state:  filepath.Join(home, ".local", "state", "pdmux"),
		notes:  filepath.Join(home, "notes.md"),
	}
	l.ledger = filepath.Join(l.state, "ledger.json")
	l.fifo = filepath.Join(l.state, "agent.sock.fifo")
	write := func(path, text string) {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(l.config, "TOKEN-ONE\n")
	write(l.other, "TOKEN-TWO\n")
	write(l.ledger, "STATE-TEXT\n")
	write(l.notes, "ordinary\n")
	if err := syscall.Mkfifo(l.fifo, 0o600); err != nil {
		t.Skipf("no pipes here: %v", err)
	}
	Protect(Protection{ConfigPath: l.config, ConfigDirs: []string{filepath.Dir(l.config)}, StateDirs: []string{l.state}})
	t.Cleanup(func() { Protect(Protection{}) })
	return l
}

func (l ownLayout) rel(path string) string { r, _ := filepath.Rel(l.home, path); return r }

func link(t *testing.T, oldname, newname string) {
	t.Helper()
	if err := os.Link(oldname, newname); err != nil {
		t.Skipf("hard links are not available here: %v", err)
	}
}

func opened(t *testing.T, path string) *os.File {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { file.Close() })
	return file
}

func TestProtection(t *testing.T) {
	t.Run("[TC-PDAGENT-325] a pipe in the state folder is refused without being opened, in both roots", func(t *testing.T) {
		l := newOwnLayout(t)
		root, err := Open(l.home)
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		temp := NewTemp([]string{filepath.Dir(l.home)}, uint32(os.Geteuid()), nil)
		done := make(chan [2]string, 1)
		go func() {
			var home, tmp string
			if file := Read(root, l.rel(l.fifo)); file.Error == nil {
				home = "read"
			}
			if file := Read(root, l.rel(l.ledger)); file.Error == nil {
				home += "+state"
			}
			if file := temp.Read(l.fifo); file.Error == nil {
				tmp = "read"
			}
			done <- [2]string{home, tmp}
		}()
		select {
		case got := <-done:
			if got != [2]string{"", ""} {
				t.Fatalf("read of a protected pipe or file answered: %v", got)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("a protected pipe was opened (the open waits for a writer)")
		}
	})

	t.Run("[TC-PDAGENT-326] where the handle's place cannot be told, the name still keeps the state folder out, in both roots", func(t *testing.T) {
		l := newOwnLayout(t)
		WithoutPlace(t.Cleanup)
		if err := os.Symlink(l.state, filepath.Join(l.home, "state-link")); err != nil {
			t.Fatal(err)
		}
		root, err := Open(l.home)
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		temp := NewTemp([]string{filepath.Dir(l.home)}, uint32(os.Geteuid()), nil)
		for _, name := range []string{l.rel(l.ledger), "state-link/ledger.json"} {
			if file := Read(root, name); file.Error == nil || len(file.Lines) != 0 {
				t.Errorf("home Read(%q) = %+v, want refused", name, file)
			}
			if chunk := Chunk(root, name, 0, 0); chunk.Error == nil || chunk.Data != "" {
				t.Errorf("home Chunk(%q) = %+v, want refused", name, chunk)
			}
		}
		for _, name := range []string{l.ledger, filepath.Join(l.home, "state-link", "ledger.json")} {
			if file := temp.Read(name); file.Error == nil || len(file.Lines) != 0 {
				t.Errorf("temp Read(%q) = %+v, want refused", name, file)
			}
			if chunk := temp.Chunk(name, 0, 0); chunk.Error == nil || chunk.Data != "" {
				t.Errorf("temp Chunk(%q) = %+v, want refused", name, chunk)
			}
		}
	})

	t.Run("[TC-PDAGENT-327] a file directly in the config folder, and a hard link to one, is refused by identity", func(t *testing.T) {
		l := newOwnLayout(t)
		WithoutPlace(t.Cleanup) // identity alone must do it
		viaOther := filepath.Join(l.home, "other-link.json")
		viaConfig := filepath.Join(l.home, "config-link.json")
		link(t, l.other, viaOther)
		link(t, l.config, viaConfig)
		for _, path := range []string{l.other, l.config, viaOther, viaConfig} {
			if !Refused(opened(t, path)) {
				t.Errorf("%s was handed out", path)
			}
		}
		if Refused(opened(t, l.notes)) {
			t.Error("an ordinary file was refused")
		}
	})

	t.Run("[TC-PDAGENT-328] a file inside the state folder is refused by where the handle is, whatever name reached it", func(t *testing.T) {
		l := newOwnLayout(t)
		if err := os.Symlink(l.state, filepath.Join(l.home, "state-link")); err != nil {
			t.Fatal(err)
		}
		if !Refused(opened(t, filepath.Join(l.home, "state-link", "ledger.json"))) {
			t.Error("a state file reached through a link was handed out")
		}
		if !Refused(opened(t, l.state)) {
			t.Error("the state folder itself was handed out")
		}
		if Refused(opened(t, l.notes)) {
			t.Error("an ordinary file was refused")
		}
	})

	t.Run("[TC-PDAGENT-329] a transfer refuses a protected root, leaves protected entries out of a listing and refuses to read them", func(t *testing.T) {
		l := newOwnLayout(t)
		link(t, l.config, filepath.Join(l.home, "config-hard.json"))
		root, err := Open(l.home)
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		// A protected root: the config file, its folder, the state folder.
		for _, name := range []string{l.rel(l.config), filepath.Dir(l.rel(l.config)), l.rel(l.state), "config-hard.json"} {
			if result := Transfer(root, transferRequest("list", name)); result.Error == nil || len(result.Entries) != 0 {
				t.Errorf("list of %q = %+v, want refused", name, result)
			}
		}
		// A listing of the home leaves out the hard link, and the folders that are protected whole.
		listed := Transfer(root, transferRequest("list", ""))
		if listed.Error != nil {
			t.Fatalf("list of the home: %s", *listed.Error)
		}
		names := map[string]bool{}
		for _, entry := range listed.Entries {
			names[entry.Path] = true
		}
		if names["config-hard.json"] {
			t.Errorf("a protected entry was listed: %v", names)
		}
		if !names["notes.md"] {
			t.Errorf("an ordinary entry went missing: %v", names)
		}
		// The folder's own listing is refused; and reading a protected file by its stat is refused.
		for _, name := range []string{l.rel(l.config), "config-hard.json", l.rel(l.other)} {
			info, err := os.Lstat(filepath.Join(l.home, name))
			if err != nil {
				t.Fatal(err)
			}
			request := transferRequest("read", name)
			request.Size = int(info.Size())
			request.Modified = info.ModTime().UTC().Format(time.RFC3339Nano)
			if result := Transfer(root, request); result.Error == nil || result.Data != "" {
				t.Errorf("read of %q = %+v, want refused", name, result)
			}
		}
		// And an ordinary file still goes through.
		info, _ := os.Lstat(l.notes)
		request := transferRequest("read", "notes.md")
		request.Size = int(info.Size())
		request.Modified = info.ModTime().UTC().Format(time.RFC3339Nano)
		if result := Transfer(root, request); result.Error != nil || result.Data == "" {
			t.Errorf("read of an ordinary file = %+v", result)
		}
	})

	t.Run("[TC-PDAGENT-330] the link check does not answer for a protected file", func(t *testing.T) {
		l := newOwnLayout(t)
		root, err := Open(l.home)
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		homes := HomeSpellings(l.home)
		for _, path := range []string{l.config, l.other, l.ledger} {
			if name, ok := Resolve(root, homes, l.home, path); ok {
				t.Errorf("Resolve(%s) = %q, want no answer", path, name)
			}
		}
		temp := NewTemp([]string{filepath.Dir(l.home)}, uint32(os.Geteuid()), nil)
		for _, path := range []string{l.config, l.other, l.ledger} {
			if _, ok := temp.Resolve(path); ok {
				t.Errorf("Temp.Resolve(%s) answered", path)
			}
		}
		if _, ok := Resolve(root, homes, l.home, l.notes); !ok {
			t.Error("an ordinary file stopped resolving")
		}
	})
}

var _ = protocol.FsTransferRequest{}
