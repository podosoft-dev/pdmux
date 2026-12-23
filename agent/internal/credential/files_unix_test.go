//go:build linux || darwin

package credential

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const specHost = "00000000-0000-4000-8000-0000000000d1"

func fileItem(n, revision int, path, value string) protocol.AgentCredential {
	replace := false
	return protocol.AgentCredential{ID: specID(n), Revision: specID(revision), Kind: protocol.CredentialFile, Path: &path, Replace: &replace, Value: &value}
}

func replacing(item protocol.AgentCredential) protocol.AgentCredential {
	yes := true
	item.Replace = &yes
	return item
}

// disk is a host's home and state folder. Keepers come and go; the disk stays.
type disk struct {
	*testing.T
	home, state string
	guarded     []string
	last        []protocol.AgentCredentialItemState
	n           int
}

func newDisk(t *testing.T) *disk {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	d := &disk{T: t, home: filepath.Join(base, "home"), state: filepath.Join(base, "state")}
	if err := os.Mkdir(d.home, 0o755); err != nil {
		t.Fatal(err)
	}
	return d
}

// keeper is an agent that starts on this host and is welcomed.
func (d *disk) keeper(own ...string) *Keeper {
	d.Helper()
	k := New(Options{Send: (&answers{}).send, Dir: d.state, Home: d.home, Own: own, Identity: "spec", Protect: func(paths []string) { d.guarded = paths }})
	k.Welcomed(specHost)
	k.settle()
	return k
}

// give applies a list and says its answer as "state code" for each item.
func (d *disk) give(k *Keeper, items ...protocol.AgentCredential) (said []string) {
	d.Helper()
	d.n++
	sent := &answers{}
	k.options.Send = sent.send
	k.Receive(listOf(d.n, items...))
	k.settle()
	if len(sent.got) != 1 {
		d.Fatalf("%d answers", len(sent.got))
	}
	d.last = sent.got[0].Items
	for _, item := range d.last {
		text := item.State
		if item.Code != nil {
			text += " " + *item.Code
		}
		said = append(said, text)
	}
	return said
}

func (d *disk) want(got []string, want ...string) {
	d.Helper()
	if !slices.Equal(got, want) {
		d.Errorf("answered %q, want %q", got, want)
	}
}

func (d *disk) at(path string) string { return filepath.Join(d.home, path) }

func (d *disk) has(path, text string) {
	d.Helper()
	if got, err := os.ReadFile(d.at(path)); err != nil || string(got) != text {
		d.Errorf("%s has %q (%v), want %q", path, got, err, text)
	}
}

func (d *disk) hasNo(path string) {
	d.Helper()
	if _, err := os.Lstat(d.at(path)); !errors.Is(err, os.ErrNotExist) {
		d.Errorf("%s is there (%v)", path, err)
	}
}

// person writes a file as somebody else would. ⚠ OF ANOTHER SIZE than what was there: the clock
// of a file can stand still for some milliseconds.
func (d *disk) person(path, text string) {
	d.Helper()
	if err := os.MkdirAll(filepath.Dir(d.at(path)), 0o755); err != nil {
		d.Fatal(err)
	}
	if err := os.WriteFile(d.at(path), []byte(text), 0o644); err != nil {
		d.Fatal(err)
	}
}

// names are the files below the home folder.
func (d *disk) names() (names []string) {
	_ = filepath.WalkDir(d.home, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && !entry.IsDir() {
			name, _ := filepath.Rel(d.home, path)
			names = append(names, name)
		}
		return nil
	})
	return names
}

func (d *disk) onlyHas(names ...string) {
	d.Helper()
	if got := d.names(); !slices.Equal(got, names) {
		d.Errorf("the home folder has %q, want %q", got, names)
	}
}

func TestWrittenFile(t *testing.T) {
	t.Run("[TC-PDAGENT-556] the file is 0600 and a new folder 0700, whole and as it was sent", func(t *testing.T) {
		d := newDisk(t)
		d.person("there/other", "x")
		value := "{\n  \"key\": \"a value 🙂 of it\"\n}\n"
		k := d.keeper()
		d.want(d.give(k, fileItem(1, 1, "there/new/deep/auth.json", value)), "applied")
		d.has("there/new/deep/auth.json", value)
		for path, mode := range map[string]os.FileMode{"there": 0o755, "there/new": 0o700, "there/new/deep": 0o700, "there/new/deep/auth.json": 0o600} {
			if info, err := os.Stat(d.at(path)); err != nil || info.Mode().Perm() != mode {
				t.Errorf("%s: %v, want %o (%v)", path, info.Mode(), mode, err)
			}
		}
		if info, err := os.Stat(k.files.path(specHost)); err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("the ledger: %v (%v)", info, err)
		}
	})

	t.Run("[TC-PDAGENT-556] who reads while it is replaced sees the old text or the new", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		texts := [2]string{strings.Repeat("old-value\n", 1600), strings.Repeat("the new one\n", 1300)}
		d.give(k, fileItem(1, 1, "auth", texts[0]))
		stop, bad, reads := make(chan struct{}), make(chan string, 1), 0
		go func() {
			defer close(bad)
			for {
				select {
				case <-stop:
					return
				default:
				}
				reads++
				got, err := os.ReadFile(d.at("auth"))
				if err != nil || string(got) != texts[0] && string(got) != texts[1] {
					bad <- string(got[:min(len(got), 20)])
					return
				}
			}
		}()
		for n := 2; n < 60; n++ {
			d.want(d.give(k, fileItem(1, n, "auth", texts[n%2])), "applied")
		}
		close(stop)
		for got := range bad {
			t.Errorf("a part was read: %q", got)
		}
		if reads < 10 {
			t.Errorf("only %d reads", reads)
		}
	})

	t.Run("[TC-PDAGENT-556] the same revision writes nothing, and a file that is gone comes back", func(t *testing.T) {
		d := newDisk(t)
		item := fileItem(1, 1, "auth", "the-value")
		d.give(d.keeper(), item)
		before, _ := os.Stat(d.at("auth"))
		k := d.keeper()
		d.want(d.give(k, item), "applied")
		if after, _ := os.Stat(d.at("auth")); !os.SameFile(before, after) {
			t.Error("it was written again")
		}
		_ = os.Remove(d.at("auth"))
		d.want(d.give(k, item), "applied")
		d.has("auth", "the-value")
	})
}

func TestRefusedPath(t *testing.T) {
	t.Run("[TC-PDAGENT-557] nothing is written outside the home folder, through a link or in the agent's folders", func(t *testing.T) {
		d := newDisk(t)
		outside := t.TempDir()
		d.person("inside/file", "x")
		d.person("own/agent.json", "token")
		d.person("own-state/x", "x")
		for name, to := range map[string]string{"link-out": outside, "link-in": d.at("inside"), "link-file": d.at("inside/file")} {
			if err := os.Symlink(to, d.at(name)); err != nil {
				t.Fatal(err)
			}
		}
		before := d.names()
		k := d.keeper(d.at("own/agent.json"), d.at("own-state"))
		for _, path := range []string{
			"/etc/x", "../x", "a/../../x", "a/./x", "a//x", "a/", "~/x", "~root/x", `a\x`, "a\x00x",
			"link-out/x", "link-in/x", "link-in/new/x", "link-file", "inside/file/x", "inside",
			"own/agent.json", "own-state/new", "own-state/deep/new",
			".config/pdmux", ".config/pdmux/agent.json", ".local/state/pdmux/x", ".Config/PDMUX/x", strings.Repeat("a", 256),
		} {
			d.want(d.give(k, replacing(fileItem(1, 1, path, "the-value"))), "failed CREDENTIAL_PATH_REFUSED")
		}
		if left, _ := os.ReadDir(outside); len(left) != 0 {
			t.Errorf("written outside: %v", left)
		}
		d.onlyHas(before...)
		d.has("inside/file", "x")
		// Beside the agent's own file is a place like any other.
		d.want(d.give(k, fileItem(1, 1, "own/other", "the-value")), "applied")
	})

	t.Run("[TC-PDAGENT-557] a host that keeps no list of its files takes none", func(t *testing.T) {
		d := newDisk(t)
		d.state = ""
		k := d.keeper()
		if k.Ability().File || !k.Ability().Env {
			t.Errorf("it offers %+v", k.Ability())
		}
		d.want(d.give(k, fileItem(1, 1, "auth", "the-value")), "failed CREDENTIAL_KIND_UNSUPPORTED")
		d.onlyHas()
	})
}

func TestExistingFile(t *testing.T) {
	t.Run("[TC-PDAGENT-558] a file that is there is replaced only when it may be", func(t *testing.T) {
		d := newDisk(t)
		d.person("auth", "a person's")
		k := d.keeper()
		item := fileItem(1, 1, "auth", "the-value")
		d.want(d.give(k, item), "failed CREDENTIAL_FILE_EXISTS")
		d.has("auth", "a person's")
		d.want(d.give(k), []string{}...) // it was never this agent's, so nothing is taken away
		d.has("auth", "a person's")
		d.want(d.give(k, replacing(item)), "applied")
		d.has("auth", "the-value")
		if info, _ := os.Stat(d.at("auth")); info.Mode().Perm() != 0o600 {
			t.Errorf("it kept the mode %v", info.Mode())
		}
	})

	t.Run("[TC-PDAGENT-558] one that a person changed since is replaced only when it may be", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "auth", "the-value"))
		d.person("auth", "signed in again")
		d.want(d.give(k, fileItem(1, 1, "auth", "the-value")), "applied")
		d.has("auth", "signed in again")
		next := fileItem(1, 2, "auth", "the-second-value")
		d.want(d.give(k, next), "failed CREDENTIAL_FILE_CHANGED")
		d.has("auth", "signed in again")
		d.want(d.give(k, replacing(next)), "applied")
		d.has("auth", "the-second-value")
	})

	t.Run("[TC-PDAGENT-558] two of one path are both refused, and one that is there stays", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		one, two := fileItem(1, 1, "auth", "the-first-value"), fileItem(2, 2, "auth", "the-second-value")
		d.want(d.give(k, one, two), "failed CREDENTIAL_CONFLICT", "failed CREDENTIAL_CONFLICT")
		d.onlyHas()
		d.want(d.give(k, two), "applied")
		d.want(d.give(k, one, two), "failed CREDENTIAL_CONFLICT", "applied")
		d.has("auth", "the-second-value")
		// The path goes to another credential: one is taken away, and the file is the other's.
		d.want(d.give(k, one), "applied", "removed")
		d.has("auth", "the-first-value")
		d.want(d.give(k), "removed", "removed")
		d.onlyHas()
	})
}

func TestNothingLeft(t *testing.T) {
	leftovers := func(d *disk) (left []string) {
		for _, name := range d.names() {
			if strings.Contains(name, ".pdmux-credential-") {
				left = append(left, name)
			}
		}
		return left
	}

	t.Run("[TC-PDAGENT-559] an agent that died while it wrote leaves no file beside the target", func(t *testing.T) {
		// Each is what a death at that point leaves: the ledger names the write that began.
		for name, died := range map[string]func(d *disk, k *Keeper, one *entry){
			"before the file": func(*disk, *Keeper, *entry) {},
			"while it wrote":  func(d *disk, _ *Keeper, one *entry) { d.person("sub/"+one.Next.Temp, "the-sec") },
			"before the rename": func(d *disk, k *Keeper, one *entry) {
				d.person("sub/"+one.Next.Temp, "the-second-value")
				d.noteTemp(one)
			},
		} {
			d := newDisk(t)
			k := d.keeper()
			d.give(k, fileItem(1, 1, "sub/auth", "the-value"))
			one := k.files.ledger.Files[0]
			one.Next = &writing{ID: one.ID, Revision: specID(2), Temp: tempName()}
			died(d, k, one)
			if err := k.files.save(); err != nil {
				t.Fatal(err)
			}
			k = d.keeper()
			d.onlyHas("sub/auth")
			d.has("sub/auth", "the-value")
			d.want(d.give(k), "removed")
			d.onlyHas()
			if t.Failed() {
				t.Fatalf("died %s", name)
			}
		}
	})

	t.Run("[TC-PDAGENT-559] one that died right after the file was in place knows it as its own", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "auth", "the-value"))
		one := k.files.ledger.Files[0]
		one.Next = &writing{ID: one.ID, Revision: specID(2), Temp: tempName()}
		d.person(one.Next.Temp, "the-second-value")
		d.noteTemp(one)
		_ = k.files.save()
		if err := os.Rename(d.at(one.Next.Temp), d.at("auth")); err != nil {
			t.Fatal(err)
		}
		k = d.keeper()
		if got := k.files.ledger.Files[0]; got.Revision != specID(2) || got.Next != nil {
			t.Errorf("the ledger says %+v", got)
		}
		d.want(d.give(k), "removed")
		d.onlyHas()
	})

	t.Run("[TC-PDAGENT-559] the same failure five times leaves what one leaves", func(t *testing.T) {
		if os.Getuid() == 0 {
			t.Skip("root writes into every folder")
		}
		d := newDisk(t)
		d.person("sub/other", "x")
		k := d.keeper()
		if err := os.Chmod(d.at("sub"), 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(d.at("sub"), 0o700) })
		for range 5 {
			d.want(d.give(k, fileItem(1, 1, "sub/auth", "the-value")), "failed CREDENTIAL_WRITE_FAILED")
		}
		if n := len(k.files.ledger.Files); n != 0 || leftovers(d) != nil {
			t.Errorf("left %d entries and %q", n, leftovers(d))
		}
		_ = os.Chmod(d.at("sub"), 0o700)

		// And one that fails when the new text is ready: the target was written meanwhile.
		d.give(k, fileItem(1, 1, "sub/auth", "the-value"))
		stale, _ := os.Stat(d.at("sub/auth"))
		d.person("sub/auth", "signed in again")
		dir, name, err := k.files.folder(place{Path: "sub/auth"}, false)
		if err != nil {
			t.Fatal(err)
		}
		defer dir.Close()
		for range 5 {
			if err := k.files.write(dir, name, stale, k.files.ledger.Files[0], fileItem(1, 2, "sub/auth", "the-second-value")); !errors.Is(err, errFileMoved) {
				t.Errorf("it was written over: %v", err)
			}
		}
		d.has("sub/auth", "signed in again")
		if n := len(k.files.ledger.Files); n != 1 || k.files.ledger.Files[0].Next != nil || leftovers(d) != nil {
			t.Errorf("left %d entries and %q", n, leftovers(d))
		}
	})

	t.Run("[TC-PDAGENT-559] a list of files that cannot be written down writes no file", func(t *testing.T) {
		if os.Getuid() == 0 {
			t.Skip("root writes into every folder")
		}
		d := newDisk(t)
		k := d.keeper()
		if err := os.WriteFile(d.state, nil, 0o600); err != nil { // a file where the folder should be
			t.Fatal(err)
		}
		before, _ := os.Stat(d.home)
		d.want(d.give(k, fileItem(1, 1, "auth", "the-value")), "failed CREDENTIAL_WRITE_FAILED")
		d.onlyHas()
		// Not even for a moment: an agent that dies then would leave what nobody knows of.
		if after, _ := os.Stat(d.home); !after.ModTime().Equal(before.ModTime()) {
			t.Error("something was in the home folder before it was written down")
		}
	})
}

// noteTemp writes down the file beside the target, as the agent does before the rename.
func (d *disk) noteTemp(one *entry) {
	d.Helper()
	info, err := os.Stat(filepath.Join(d.home, filepath.Dir(one.Path), one.Next.Temp))
	if err != nil {
		d.Fatal(err)
	}
	one.Next.mark = markOf(info)
}

func TestTakenAway(t *testing.T) {
	t.Run("[TC-PDAGENT-560] what is taken away is removed only as it was written", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "kept/a", "the-value"), fileItem(2, 2, "b", "the-value"), fileItem(3, 3, "c", "the-value"))
		d.person("b", "signed in again")
		_ = os.Remove(d.at("c"))
		k = d.keeper() // and an agent that started again knows as much
		d.want(d.give(k), "failed CREDENTIAL_FILE_CHANGED", "removed", "removed")
		d.onlyHas("b")
		d.has("b", "signed in again")
		// Asked again it says the same, until the person has removed it.
		d.want(d.give(k), "failed CREDENTIAL_FILE_CHANGED", "removed", "removed")
		_ = os.Remove(d.at("b"))
		// Nothing confirms an answer, so what is gone is named in each, also by the next agent.
		d.want(d.give(k), "removed", "removed", "removed")
		d.want(d.give(d.keeper()), "removed", "removed", "removed")
	})

	t.Run("[TC-PDAGENT-560] the same length at another time counts as changed", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "a", "the-value"))
		time.Sleep(20 * time.Millisecond)
		d.person("a", "THE-VALUE")
		d.want(d.give(k), "failed CREDENTIAL_FILE_CHANGED")
		d.has("a", "THE-VALUE")
	})

	t.Run("[TC-PDAGENT-560] one that cannot be read or not be taken is left as it is", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "a", "the-value"))
		yes, unreadable := true, fileItem(1, 2, "a", "")
		unreadable.Value, unreadable.Unreadable = nil, &yes
		d.want(d.give(k, unreadable), "failed CREDENTIAL_UNREADABLE")
		d.want(d.give(k, fileItem(1, 2, "a", "short")), "failed CREDENTIAL_INVALID")
		d.want(d.give(k, fileItem(1, 2, "../a", "the-value")), "failed CREDENTIAL_PATH_REFUSED")
		d.has("a", "the-value")
	})

	t.Run("[TC-PDAGENT-560] one whose folder became a link is not looked for there", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "sub/a", "the-value"))
		if err := errors.Join(os.Rename(d.at("sub"), d.at("moved")), os.Symlink("moved", d.at("sub"))); err != nil {
			t.Fatal(err)
		}
		d.want(d.give(k), "failed CREDENTIAL_FILE_CHANGED")
		d.has("moved/a", "the-value")
	})

	t.Run("[TC-PDAGENT-560] with its list damaged or gone the agent removes and replaces nothing", func(t *testing.T) {
		for name, harm := range map[string]func(path string) error{
			"cut short": func(path string) error { return os.WriteFile(path, []byte(`{"files":[{"id"`), 0o600) },
			"gone":      os.Remove,
			"names elsewhere": func(path string) error {
				return os.WriteFile(path, []byte(`{"files":[{"id":"x","path":"../state/y"}]}`), 0o600)
			},
		} {
			d := newDisk(t)
			k := d.keeper()
			d.give(k, fileItem(1, 1, "a", "the-value"))
			if err := harm(k.files.path(specHost)); err != nil {
				t.Fatal(err)
			}
			k = d.keeper()
			d.want(d.give(k), []string{}...)
			d.has("a", "the-value")
			d.want(d.give(k, fileItem(1, 1, "a", "the-value")), "failed CREDENTIAL_FILE_EXISTS")
			d.want(d.give(k, replacing(fileItem(1, 1, "a", "the-value"))), "applied")
			d.want(d.give(d.keeper()), "removed")
			d.onlyHas()
			if t.Failed() {
				t.Fatalf("the list was %s", name)
			}
		}
	})
}

func TestNewerList(t *testing.T) {
	t.Run("[TC-PDAGENT-560] a list that comes while another is written stops it, and what it left is finished", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(9, 9, "old", "the-old-value"))
		sent := &answers{}
		k.options.Send = sent.send
		k.Receive(listOf(5, fileItem(1, 1, "a", "the-value"), fileItem(2, 2, "b", "the-value")))
		k.mu.Lock()
		older := k.pending
		k.pending = nil
		k.mu.Unlock()
		k.Receive(listOf(6, fileItem(2, 3, "b", "the-newer-value")))
		if k.putFiles(older) {
			t.Error("the older list was applied to its end")
		}
		d.onlyHas("old")
		k.settle()
		if got := sent.said(); !slices.Equal(got, []string{"6: applied removed"}) {
			t.Errorf("answered %q", got)
		}
		d.onlyHas("b")
		d.has("b", "the-newer-value")
	})
}

func TestLedgerText(t *testing.T) {
	t.Run("[TC-PDAGENT-551] the list of files has no value in it, and the log no path and no value", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "a", "the-value-itself"))
		text, err := os.ReadFile(k.files.path(specHost))
		if err != nil || !bytes.Contains(text, []byte(specID(1))) || bytes.Contains(text, []byte("the-value")) {
			t.Errorf("%s (%v)", text, err)
		}
	})
}

func TestProtectedPaths(t *testing.T) {
	t.Run("[TC-PDAGENT-561] the files are named to the readers from the start until they are taken away", func(t *testing.T) {
		d := newDisk(t)
		d.give(d.keeper(), fileItem(1, 1, "a", "the-value"))
		d.guarded = nil
		k := New(Options{Send: (&answers{}).send, Dir: d.state, Home: d.home, Protect: func(paths []string) { d.guarded = paths }})
		if !slices.Equal(d.guarded, []string{d.at("a")}) {
			t.Errorf("before the welcome: %q", d.guarded)
		}
		k.Welcomed("00000000-0000-4000-8000-0000000000d2") // another host's agent on this machine
		k.settle()
		d.give(k, fileItem(2, 2, "b", "the-value"))
		if !slices.Equal(d.guarded, []string{d.at("a"), d.at("b")}) {
			t.Errorf("with two hosts: %q", d.guarded)
		}
		d.want(d.give(k), "removed")
		if !slices.Equal(d.guarded, []string{d.at("a")}) {
			t.Errorf("after it was taken away: %q", d.guarded)
		}
		d.has("a", "the-value")
	})
}

func TestHostDeletedFiles(t *testing.T) {
	t.Run("[TC-PDAGENT-562] a deleted host's files go, except one that was changed", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "a", "the-value"), fileItem(2, 2, "b", "the-value"))
		d.person("b", "signed in again")
		k.Receive(listOf(50, fileItem(3, 3, "c", "the-value")))
		k.HostDeleted()
		k.settle()
		d.onlyHas("b")
		if len(k.files.ledger.Files) != 1 {
			t.Error("the file that stays is not known any more")
		}

		d.want(d.give(k, replacing(fileItem(2, 4, "b", "the-value"))), "applied")
		k.HostDeleted()
		if lists, err := os.ReadDir(k.files.lists()); err != nil || len(lists) != 0 {
			t.Errorf("the host left %v (%v)", lists, err)
		}
	})
}

func TestComingValues(t *testing.T) {
	t.Run("[TC-PDAGENT-565] a file's value counts from its list on, and until the file is gone", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		values := func() []string {
			lease := k.Lease(t.Context())
			defer lease.Release()
			return lease.Values()
		}
		k.Receive(listOf(1, fileItem(1, 1, "a", "the-value\n")))
		if got := values(); !slices.Equal(got, []string{"the-value"}) {
			t.Errorf("before it is written: %q", got)
		}
		k.settle()
		k.Receive(listOf(2))
		if got := values(); !slices.Equal(got, []string{"the-value"}) {
			t.Errorf("before it is removed: %q", got)
		}
		k.settle()
		if got := values(); len(got) != 0 {
			t.Errorf("after it was removed: %q", got)
		}
	})
}

func byName(n, revision int, name, value string) protocol.AgentCredential {
	item := fileItem(n, revision, "", value)
	item.Path, item.Name = nil, &name
	return item
}

func TestFileByName(t *testing.T) {
	t.Run("[TC-PDAGENT-556] a file without a path is in the agent's own folder, by its name", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.want(d.give(k, byName(1, 1, "deploy-key", "the-value"), fileItem(2, 2, "deploy-key", "another-value")), "applied", "applied")
		path := filepath.Join(d.state, "deploy-key")
		if got, err := os.ReadFile(path); err != nil || string(got) != "the-value" {
			t.Errorf("%q (%v)", got, err)
		}
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("%v (%v)", info, err)
		}
		d.has("deploy-key", "another-value")
		if !slices.Contains(d.guarded, path) {
			t.Errorf("only these are kept from the readers: %q", d.guarded)
		}
		k = d.keeper()
		d.want(d.give(k, byName(1, 3, "deploy-key", "the-next-value")), "applied", "removed")
		d.want(d.give(k), "removed", "removed")
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("it is still there (%v)", err)
		}
	})

	t.Run("[TC-PDAGENT-557] a name that is not plain, and neither name nor path, fail alone", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		names := []string{"a/b", "../a", "..", ".", ".hosts", ".hidden", "a\\b", "~", "a b", "a\x00b", "🙂"}
		items, want := []protocol.AgentCredential{}, []string{}
		for i, name := range names {
			items, want = append(items, byName(i, i, name, "the-value")), append(want, "failed CREDENTIAL_NAME_REFUSED")
		}
		neither := byName(50, 50, "", "the-value")
		neither.Name = nil
		items, want = append(items, neither, byName(51, 51, "plain.json", "the-value")), append(want, "failed CREDENTIAL_INVALID", "applied")
		d.want(d.give(k, items...), want...)
		left, _ := os.ReadDir(d.state)
		if len(left) != 2 { // the lists and the one file
			t.Errorf("the folder has %v", left)
		}
		d.onlyHas()
	})
}

func TestHeldFiles(t *testing.T) {
	held := func(k *Keeper) string {
		said := k.Ability().Held
		if said == nil {
			return "cannot say"
		}
		text := "holds"
		for _, one := range *said {
			text += " " + one.ID[len(one.ID)-1:] + "/" + one.Revision[len(one.Revision)-1:]
		}
		return text
	}
	fresh := func(d *disk, identity string) *Keeper {
		return New(Options{Send: (&answers{}).send, Dir: d.state, Home: d.home, Identity: identity})
	}
	want := func(t *testing.T, k *Keeper, text string) {
		t.Helper()
		if got := held(k); got != text {
			t.Errorf("it says %q, want %q", got, text)
		}
	}

	t.Run("[TC-PDAGENT-560] the hello names what the host holds, before a list and after a restart", func(t *testing.T) {
		d := newDisk(t)
		want(t, fresh(d, "spec"), "holds")
		k := d.keeper()
		want(t, k, "holds")
		d.give(k, fileItem(1, 1, "a", "the-value"), fileItem(2, 2, "../b", "the-value"), envItem(3, "KEY", "the-value"))
		want(t, k, "holds 1/1 3/3")
		k.Disconnected()
		want(t, k, "holds 1/1 3/3")
		// Before its first welcome, and without the variable, which was in memory alone.
		want(t, fresh(d, "spec"), "holds 1/1")
		d.give(k)
		want(t, k, "holds")
		want(t, fresh(d, "spec"), "holds")
	})

	t.Run("[TC-PDAGENT-560] it says nothing where another registration or a damaged list leaves it unsure", func(t *testing.T) {
		d := newDisk(t)
		d.give(d.keeper(), fileItem(1, 1, "a", "the-value"))
		k := fresh(d, "another")
		want(t, k, "cannot say")
		k.Welcomed(specHost) // the same host after all, with a new token
		k.settle()
		want(t, k, "holds 1/1")
		want(t, fresh(d, "another"), "holds 1/1")
		// An agent of another host beside it knows itself once it was told who it is.
		k = fresh(d, "a third")
		want(t, k, "cannot say")
		k.Welcomed(specID(77))
		k.settle()
		want(t, k, "holds")
		want(t, fresh(d, "a third"), "holds")
		want(t, fresh(d, "another"), "holds 1/1")

		if err := os.WriteFile(k.files.path(specHost), []byte("{"), 0o600); err != nil {
			t.Fatal(err)
		}
		want(t, fresh(d, "spec"), "cannot say")
		k = d.keeper()
		want(t, k, "cannot say")
		d.give(k, fileItem(2, 2, "b", "the-value"))
		want(t, k, "cannot say") // the file of the damaged list is still there
		want(t, fresh(d, "spec"), "cannot say")
		_ = os.Remove(k.files.path(specHost) + damaged)
		want(t, fresh(d, "spec"), "holds 2/2")
	})
}

func TestNamedUntilItIsBack(t *testing.T) {
	t.Run("[TC-PDAGENT-560] a file that was taken away is named in every answer, the newest sixteen, until it is listed", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		for n := 1; n <= 20; n++ {
			d.give(k, fileItem(n, n, "a", "the-value"))
		}
		k = d.keeper()
		got := d.give(k, fileItem(20, 20, "a", "the-value"))
		if len(got) != 1+goneMax || got[0] != "applied" {
			t.Errorf("answered %q", got)
		}
		if first := k.files.ledger.Gone[0].ID; first != specID(4) {
			t.Errorf("the oldest that is named is %s", first)
		}
		if got := d.give(k, fileItem(19, 21, "b", "the-value"), fileItem(20, 20, "a", "the-value")); len(got) != 2+goneMax-1 {
			t.Errorf("one that is back is still named as gone: %q", got)
		}
		// Changed by a person and off the list, it is named once, as what it is.
		d.person("b", "signed in again")
		got = d.give(k, fileItem(20, 20, "a", "the-value"))
		if len(got) != 2+goneMax-1 || got[1] != "failed CREDENTIAL_FILE_CHANGED" {
			t.Errorf("answered %q", got)
		}
	})

	t.Run("[TC-PDAGENT-560] one that has a file in another place is not named as gone", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "a", "the-value"))
		d.give(k, fileItem(1, 1, "b", "the-value"))
		d.give(k, fileItem(1, 1, "c", "the-value"), fileItem(2, 2, "b", "another-value"))
		if gone := k.files.ledger.Gone; len(gone) != 0 {
			t.Errorf("noted as gone: %v", gone)
		}
		yes, item := true, fileItem(1, 1, "d", "")
		item.Value, item.Unreadable = nil, &yes
		d.want(d.give(k, item), "failed CREDENTIAL_UNREADABLE", "removed")
		d.has("c", "the-value")
		d.person("c", "signed in again")
		d.want(d.give(k), "failed CREDENTIAL_FILE_CHANGED", "removed")
	})

	t.Run("[TC-PDAGENT-560] one that came back in another's place is not named as gone", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "a", "the-value"))
		d.give(k, fileItem(2, 2, "a", "another-value"))
		d.want(d.give(k, fileItem(1, 1, "a", "the-value")), "applied", "removed")
		d.person("a", "signed in again")
		d.want(d.give(k), "failed CREDENTIAL_FILE_CHANGED", "removed")
	})

	t.Run("[TC-PDAGENT-560] where an answer has no room for all, the one that went last is named", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(50, 50, "changed", "the-value"))
		d.person("changed", "signed in again")
		for n := 1; n <= goneMax; n++ {
			d.give(k, fileItem(n, n, "a", "the-value"))
		}
		full := []protocol.AgentCredential{}
		for n := 100; n < 100+answerMax/2; n++ {
			full = append(full, envItem(n, "KEY_"+strconv.Itoa(n), "the-value"))
		}
		d.give(k, full...)
		if len(d.last) != answerMax || !slices.ContainsFunc(d.last, func(one protocol.AgentCredentialItemState) bool { return one.ID == specID(goneMax) }) {
			t.Errorf("%d items, without the last", len(d.last))
		}
	})

	t.Run("[TC-PDAGENT-560] one that became a variable has no file", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		d.give(k, fileItem(1, 1, "a", "the-value"))
		d.want(d.give(k, envItem(1, "KEY", "the-value")), "applied")
		d.onlyHas()
	})

	t.Run("[TC-PDAGENT-560] one without a value whose file is not there is named as gone", func(t *testing.T) {
		d := newDisk(t)
		k := d.keeper()
		yes, item := true, fileItem(1, 1, "a", "the-value")
		d.give(k, item)
		item.Value, item.Unreadable = nil, &yes
		d.want(d.give(k, item), "failed CREDENTIAL_UNREADABLE")
		_ = os.Remove(d.at("a"))
		for range 2 {
			d.want(d.give(k, item), "removed CREDENTIAL_UNREADABLE")
		}
		d.onlyHas()
	})
}

// TestSwappedFolder has a person's other program put another folder in place of the one that was looked at, before it is
// opened. Nothing in the agent waits between the two, so two folders change places all the time and it is tried until both
// were met: one that is still the same, and one that is not. OpenRoot alone would take the second for the first.
func TestSwappedFolder(t *testing.T) {
	t.Run("[TC-PDAGENT-557] a folder that another took the place of after the look is not opened", func(t *testing.T) {
		d := newDisk(t)
		for _, name := range []string{"one", "two"} {
			d.person(name+"/file", name)
		}
		home, err := os.OpenRoot(d.home)
		if err != nil {
			t.Fatal(err)
		}
		defer home.Close()
		stop, stopped := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(stopped)
			for {
				select {
				case <-stop:
					return
				default:
				}
				for _, move := range [][2]string{{"one", "spare"}, {"two", "one"}, {"spare", "two"}} {
					if err := os.Rename(d.at(move[0]), d.at(move[1])); err != nil {
						t.Error(err)
						return
					}
				}
			}
		}()
		defer func() { close(stop); <-stopped }()

		// While the names change, "one" is not there for a moment: that is no refusal.
		same, swapped := 0, 0
		for deadline := time.Now().Add(20 * time.Second); (same == 0 || swapped == 0) && time.Now().Before(deadline); {
			next, err := step(home, "one", false)
			switch {
			case err == nil:
				same++
				next.Close()
			case errors.Is(err, errRefusedPath):
				swapped++
			case !errors.Is(err, os.ErrNotExist):
				t.Fatal(err)
			}
		}
		if same == 0 || swapped == 0 {
			t.Errorf("opened %d times and refused %d times: want both", same, swapped)
		}
	})
}
