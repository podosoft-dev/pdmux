package check

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// put writes a file of a fixture.
func put(t *testing.T, dir, name, content string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// upstreamed is a repository on main with one commit, pushed to a bare
// repository it tracks: (work, root of both).
func upstreamed(t *testing.T) (string, string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	// git names folders by their paths without links, and /var on macOS is one.
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	runGit(t, root, "init", "-q", "--bare", "-b", "main", "up.git")
	work := filepath.Join(root, "work")
	runGit(t, root, "init", "-q", "-b", "main", "work")
	runGit(t, work, "remote", "add", "origin", filepath.Join(root, "up.git"))
	put(t, work, "a.txt", "a\n")
	put(t, work, "keep.txt", "keep\n")
	runGit(t, work, "add", ".")
	// Before the note, as a repository a run works in is.
	before(t, work, "commit", "-q", "-m", "a")
	runGit(t, work, "push", "-q", "-u", "origin", "main")
	return work, root
}

func runRule() protocol.SessionCheckRule {
	scope := ScopeRun
	return protocol.SessionCheckRule{ID: "run", Kind: "git", Test: str("clean"), Scope: &scope}
}

// noted is the note of dir for session $1, taken now.
func noted(t *testing.T, dir string) Note {
	t.Helper()
	note, ok := TakeNote(context.Background(), dir, DefaultNoteLimits, time.Now())
	if !ok {
		t.Fatalf("no note of %s", dir)
	}
	note.Backend, note.Session = "tmux", "$1"
	return note
}

// changes answers a scope "run" rule against the note.
func changes(t *testing.T, note Note) protocol.SessionCheckVerdict {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return runChanges(ctx, runRule(), RunNote{Note: &note, Backend: "tmux", Session: "$1"})
}

func TestRunNote(t *testing.T) {
	t.Run("[TC-PDAGENT-262] a note lists each changed file by a hash of its name, with HEAD, branch and upstream", func(t *testing.T) {
		work, _ := upstreamed(t)
		put(t, work, "a.txt", "changed secret-content\n")
		put(t, work, "staged-secret-name.txt", "staged\n")
		runGit(t, work, "add", "staged-secret-name.txt")
		put(t, work, "untracked-secret-name.txt", "new\n")
		if err := os.Remove(filepath.Join(work, "keep.txt")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("a.txt", filepath.Join(work, "link-secret-name")); err != nil {
			t.Fatal(err)
		}
		note := noted(t, work)
		head := strings.TrimSpace(runGit(t, work, "rev-parse", "HEAD"))
		if !note.Repository || !note.Complete || note.Head != head || note.Branch != "main" || note.Upstream != "refs/remotes/origin/main" {
			t.Fatalf("note = %+v", note)
		}
		want := map[string]string{"a.txt": kindFile, "staged-secret-name.txt": kindFile, "untracked-secret-name.txt": kindFile, "keep.txt": kindAbsent, "link-secret-name": kindLink}
		if len(note.Entries) != len(want) {
			t.Fatalf("entries = %d, want %d", len(note.Entries), len(want))
		}
		for name, kind := range want {
			entry, ok := note.Entries[PathKey(name)]
			if !ok || entry.Kind != kind || entry.Hash == "" {
				t.Errorf("%s: %+v", name, entry)
			}
		}
		if note.Entries[PathKey("untracked-secret-name.txt")].Status != "??" || note.Entries[PathKey("keep.txt")].Status != ".D" {
			t.Errorf("statuses = %+v", note.Entries)
		}

		state := t.TempDir()
		store := NoteStore{Dir: filepath.Join(state, "run-notes")}
		id := "0d2f4b6a-8c1e-4f3a-9b7d-5e6f7a8b9c0d"
		if err := store.Write(id, note, time.Now()); err != nil {
			t.Fatal(err)
		}
		folder, _ := os.Stat(store.Dir)
		file, _ := os.Stat(filepath.Join(store.Dir, id+".json"))
		if folder.Mode().Perm() != 0o700 || file.Mode().Perm() != 0o600 {
			t.Fatalf("modes: folder %v, file %v", folder.Mode().Perm(), file.Mode().Perm())
		}
		data, _ := os.ReadFile(filepath.Join(store.Dir, id+".json"))
		for _, outside := range []string{"secret-name", "secret-content", "a.txt", "keep.txt"} {
			if strings.Contains(string(data), outside) {
				t.Fatalf("the note holds %q in clear: %s", outside, data)
			}
		}
		// A folder others can open is refused, for writing and for reading.
		if err := os.Chmod(store.Dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Read(id); err == nil {
			t.Fatal("a note in a folder others can open was read")
		}
		if err := store.Write(id, note, time.Now()); err == nil {
			t.Fatal("a note was written into a folder others can open")
		}
	})
}

func TestRunNoteBounds(t *testing.T) {
	t.Run("[TC-PDAGENT-263] past the bounds a note is incomplete, and what it cannot cover is never a pass", func(t *testing.T) {
		work, _ := upstreamed(t)
		for i := range 3 {
			put(t, work, "dirty"+strconv.Itoa(i)+".txt", "x\n")
		}
		limits := DefaultNoteLimits
		limits.Entries = 2
		note, ok := TakeNote(context.Background(), work, limits, time.Now())
		if !ok || note.Complete || len(note.Entries) != 2 {
			t.Fatalf("note = complete %v, %d entries", note.Complete, len(note.Entries))
		}
		note.Backend, note.Session = "tmux", "$1"
		// Nothing changed since: the file the note does not list cannot be told.
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)

		// A file too large to hash is noted without a hash, and cannot be told.
		work, _ = upstreamed(t)
		put(t, work, "big.txt", strings.Repeat("b", 64))
		limits = DefaultNoteLimits
		limits.FileBytes = 16
		note, _ = TakeNote(context.Background(), work, limits, time.Now())
		note.Backend, note.Session = "tmux", "$1"
		if entry := note.Entries[PathKey("big.txt")]; !note.Complete || entry.Hash != "" || note.Covered() != 0 {
			t.Fatalf("note = %+v", note)
		}
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)

		// Past the time budget nothing more is hashed.
		h, err := newHasher(work, DefaultNoteLimits, time.Now().Add(-time.Second))
		if err != nil {
			t.Fatal(err)
		}
		defer h.close()
		if kind, hash := h.entry(statusEntry{path: "big.txt", status: "??", sub: "N..."}); kind != kindFile || hash != "" {
			t.Fatalf("past the deadline: %s %q", kind, hash)
		}
		// And past the bytes in all.
		h, _ = newHasher(work, NoteLimits{Entries: 10, FileBytes: 1 << 20, TotalBytes: 63, Time: time.Second}, time.Now().Add(time.Minute))
		defer h.close()
		if _, hash := h.entry(statusEntry{path: "big.txt", status: "??", sub: "N..."}); hash != "" {
			t.Fatal("a file past the bytes in all was hashed")
		}

		// A submodule already changed: what the run does inside it is not seen.
		work, root := upstreamed(t)
		runGit(t, root, "init", "-q", "--bare", "-b", "main", "lib.git")
		runGit(t, root, "clone", "-q", filepath.Join(root, "lib.git"), "libsrc")
		libsrc := filepath.Join(root, "libsrc")
		put(t, libsrc, "l.txt", "l\n")
		put(t, libsrc, "m.txt", "m\n")
		runGit(t, libsrc, "add", ".")
		runGit(t, libsrc, "commit", "-q", "-m", "l")
		runGit(t, libsrc, "push", "-q", "origin", "main")
		runGit(t, work, "-c", "protocol.file.allow=always", "submodule", "add", "-q", filepath.Join(root, "lib.git"), "lib")
		runGit(t, work, "commit", "-q", "-m", "sub")
		runGit(t, work, "push", "-q")
		lib := filepath.Join(work, "lib")
		// Someone moved it to a commit of their own (SC..).
		put(t, lib, "l.txt", "someone\n")
		runGit(t, lib, "commit", "-q", "-am", "someone")
		note = noted(t, work)
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)
		// The run commits inside it and pushes nothing: cannot tell, never a pass.
		put(t, lib, "l.txt", "the run's\n")
		runGit(t, lib, "commit", "-q", "-am", "run")
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)
		// One with a changed file in it (S.M.), and the run changes another.
		runGit(t, lib, "reset", "-q", "--hard", "origin/main")
		put(t, lib, "l.txt", "someone\n")
		note = noted(t, work)
		put(t, lib, "m.txt", "the run's\n")
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)
		// A submodule nobody had changed, changed by the run: the run's.
		runGit(t, lib, "checkout", "-q", "--", ".")
		note = noted(t, work)
		put(t, lib, "m.txt", "the run's\n")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 1)

		// A repository inside this one that git does not track, already there.
		work, _ = upstreamed(t)
		runGit(t, work, "init", "-q", "-b", "main", "nested")
		nested := filepath.Join(work, "nested")
		put(t, nested, "n.txt", "n\n")
		runGit(t, nested, "add", ".")
		runGit(t, nested, "commit", "-q", "-m", "n")
		note = noted(t, work)
		put(t, nested, "n.txt", "the run's\n")
		put(t, nested, "new.txt", "the run's\n")
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)
	})
}

func TestRunChangesByContent(t *testing.T) {
	t.Run("[TC-PDAGENT-264] a file is the run's when its content differs from the note, not when its name is listed", func(t *testing.T) {
		work, _ := upstreamed(t)
		put(t, work, "a.txt", "someone's change\n")
		put(t, work, "notes.txt", "someone's new file\n")
		note := noted(t, work)

		// Untouched since: the earlier changes are not the run's.
		expect(t, changes(t, note), true, ReasonRunClean, 0)
		// Written again with the same bytes: still as at the start.
		put(t, work, "a.txt", "someone's change\n")
		expect(t, changes(t, note), true, ReasonRunClean, 0)
		// An earlier changed file changed again: the run's.
		put(t, work, "a.txt", "someone's change, and the run's\n")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 1)
		// And a file nobody had changed.
		put(t, work, "keep.txt", "the run's\n")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 2)

		// Its mode, and what is staged of it, count as much as its content.
		work, _ = upstreamed(t)
		put(t, work, "a.txt", "someone's change\n")
		put(t, work, "notes.txt", "someone's new file\n")
		note = noted(t, work)
		for _, file := range []string{filepath.Join(work, "a.txt"), filepath.Join(work, "notes.txt")} {
			if err := os.Chmod(file, 0o700); err != nil {
				t.Fatal(err)
			}
			expect(t, changes(t, note), false, ReasonRunUncommitted, 1)
			if err := os.Chmod(file, 0o600); err != nil {
				t.Fatal(err)
			}
			expect(t, changes(t, note), true, ReasonRunClean, 0)
		}
		// Other content staged, the file put back: the index differs (MM).
		put(t, work, "a.txt", "the run's, staged\n")
		runGit(t, work, "add", "a.txt")
		put(t, work, "a.txt", "someone's change\n")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 1)
		// The same content staged (M.): the run changed what will be committed.
		runGit(t, work, "add", "a.txt")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 1)
		runGit(t, work, "reset", "-q", "a.txt")
		expect(t, changes(t, note), true, ReasonRunClean, 0)
	})
}

func TestRunChangesPushed(t *testing.T) {
	t.Run("[TC-PDAGENT-265] committed and pushed passes, committed alone does not, and no upstream says so", func(t *testing.T) {
		work, root := upstreamed(t)
		note := noted(t, work)
		put(t, work, "a.txt", "the run's\n")
		runGit(t, work, "commit", "-q", "-am", "run")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 1)
		runGit(t, work, "push", "-q")
		expect(t, changes(t, note), true, ReasonRunClean, 1)

		// A new branch with no upstream.
		runGit(t, work, "checkout", "-q", "-b", "feature")
		note = noted(t, work)
		put(t, work, "b.txt", "b\n")
		runGit(t, work, "add", "b.txt")
		runGit(t, work, "commit", "-q", "-m", "b")
		expect(t, changes(t, note), false, ReasonRunNoUpstream, 1)
		// Pushed without -u: the one remote branch of that name stands in.
		runGit(t, work, "push", "-q", "origin", "feature")
		expect(t, changes(t, note), true, ReasonRunClean, 1)
		// Two remotes with that branch: no telling which, so no upstream.
		runGit(t, work, "remote", "add", "second", filepath.Join(root, "up.git"))
		runGit(t, work, "fetch", "-q", "second")
		put(t, work, "c.txt", "c\n")
		runGit(t, work, "add", "c.txt")
		runGit(t, work, "commit", "-q", "-m", "c")
		expect(t, changes(t, note), false, ReasonRunNoUpstream, 2)

		// Someone's earlier change, committed by the run and not pushed, fails.
		work, _ = upstreamed(t)
		put(t, work, "keep.txt", "someone's\n")
		note = noted(t, work)
		runGit(t, work, "commit", "-q", "-am", "commit it")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 1)

		// A merge, not pushed, that carries the run's edits in the merge itself:
		// every other commit is on the upstream. Its two files are counted.
		work, root = upstreamed(t)
		note = noted(t, work)
		runGit(t, root, "clone", "-q", filepath.Join(root, "up.git"), "other")
		other := filepath.Join(root, "other")
		put(t, other, "keep.txt", "someone's, pushed\n")
		runGit(t, other, "commit", "-q", "-am", "someone")
		runGit(t, other, "push", "-q")
		runGit(t, work, "fetch", "-q")
		runGit(t, work, "merge", "-q", "--no-ff", "--no-commit", "origin/main")
		put(t, work, "a.txt", "the run's, in the merge\n")
		put(t, work, "merged.txt", "the run's, new in the merge\n")
		runGit(t, work, "add", "a.txt", "merged.txt")
		runGit(t, work, "commit", "-q", "-m", "merge")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 2)
		runGit(t, work, "push", "-q")
		expect(t, changes(t, note), true, ReasonRunClean, 3)
	})
}

func TestRunChangesShapes(t *testing.T) {
	t.Run("[TC-PDAGENT-266] a delete, a rename, a new file, and a file put back", func(t *testing.T) {
		work, _ := upstreamed(t)
		note := noted(t, work)
		if err := os.Remove(filepath.Join(work, "keep.txt")); err != nil {
			t.Fatal(err)
		}
		expect(t, changes(t, note), false, ReasonRunUncommitted, 1)
		runGit(t, work, "checkout", "-q", "--", "keep.txt")
		expect(t, changes(t, note), true, ReasonRunClean, 0)

		runGit(t, work, "mv", "keep.txt", "moved.txt")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 2)
		runGit(t, work, "mv", "moved.txt", "keep.txt")
		expect(t, changes(t, note), true, ReasonRunClean, 0)

		put(t, work, "new/deep/file.txt", "new\n")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 1)
		if err := os.RemoveAll(filepath.Join(work, "new")); err != nil {
			t.Fatal(err)
		}

		// A file someone had changed, changed by the run and put back.
		put(t, work, "a.txt", "someone's\n")
		note = noted(t, work)
		put(t, work, "a.txt", "the run's\n")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 1)
		put(t, work, "a.txt", "someone's\n")
		expect(t, changes(t, note), true, ReasonRunClean, 0)
	})
}

func TestRunChangesHead(t *testing.T) {
	t.Run("[TC-PDAGENT-267] a moved HEAD, another branch, a detached HEAD, a start commit gone, a repository with no commit", func(t *testing.T) {
		work, _ := upstreamed(t)
		runGit(t, work, "checkout", "-q", "-b", "pushed")
		put(t, work, "p.txt", "p\n")
		runGit(t, work, "add", "p.txt")
		runGit(t, work, "commit", "-q", "-m", "p")
		runGit(t, work, "push", "-q", "-u", "origin", "pushed")
		runGit(t, work, "checkout", "-q", "main")
		note := noted(t, work)

		// The run switched to a pushed branch: its content differs, all of it pushed.
		runGit(t, work, "checkout", "-q", "pushed")
		expect(t, changes(t, note), true, ReasonRunClean, 1)
		// A branch of its own, never pushed.
		runGit(t, work, "checkout", "-q", "-b", "local")
		put(t, work, "l.txt", "l\n")
		runGit(t, work, "add", "l.txt")
		runGit(t, work, "commit", "-q", "-m", "l")
		expect(t, changes(t, note), false, ReasonRunNoUpstream, 2)
		// Detached: the upstream the note had is what it must be on.
		runGit(t, work, "checkout", "-q", "--detach")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 2)
		// HEAD back where it started: the branch the run left, never pushed, fails.
		runGit(t, work, "checkout", "-q", "--detach", "main")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 1)
		runGit(t, work, "branch", "-q", "-D", "local")
		expect(t, changes(t, note), true, ReasonRunClean, 0)
		runGit(t, work, "checkout", "-q", "main")

		// Someone's branch that was never pushed is not the run's.
		runGit(t, work, "checkout", "-q", "-b", "theirs")
		put(t, work, "t.txt", "someone's, not pushed\n")
		runGit(t, work, "add", "t.txt")
		runGit(t, work, "commit", "-q", "-m", "theirs")
		runGit(t, work, "checkout", "-q", "main")
		note = noted(t, work)
		expect(t, changes(t, note), true, ReasonRunClean, 0)
		// A commit on a branch of the run's own, then back to main.
		runGit(t, work, "checkout", "-q", "-b", "fix")
		put(t, work, "a.txt", "the run's\n")
		runGit(t, work, "commit", "-q", "-am", "fix")
		runGit(t, work, "checkout", "-q", "main")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 1)
		// A note that could not list every branch cannot tell it from someone's.
		partial := note
		partial.Tips, partial.TipsAll = nil, false
		expect(t, changes(t, partial), false, ReasonRunStartPartial, 1)
		runGit(t, work, "push", "-q", "origin", "fix")
		expect(t, changes(t, note), true, ReasonRunClean, 0)
		// A commit on main, then HEAD detached at the upstream.
		put(t, work, "a.txt", "the run's, on main\n")
		runGit(t, work, "commit", "-q", "-am", "on main")
		runGit(t, work, "checkout", "-q", "--detach", "origin/main")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 1)
		runGit(t, work, "push", "-q", "origin", "main")
		expect(t, changes(t, note), true, ReasonRunClean, 0)

		// The start commit is not in the repository: no telling what changed.
		gone := note
		gone.Head = strings.Repeat("e", 40)
		expect(t, changes(t, gone), false, ReasonRunStartUnknown, -1)

		// A repository with no commit at the start.
		if _, err := exec.LookPath("git"); err != nil {
			t.Skip("no git")
		}
		root := t.TempDir()
		runGit(t, root, "init", "-q", "-b", "main", "fresh")
		fresh := filepath.Join(root, "fresh")
		note = noted(t, fresh)
		if !note.Repository || note.Head != "" {
			t.Fatalf("note = %+v", note)
		}
		expect(t, changes(t, note), true, ReasonRunClean, 0)
		put(t, fresh, "f.txt", "f\n")
		runGit(t, fresh, "add", "f.txt")
		runGit(t, fresh, "commit", "-q", "-m", "f")
		expect(t, changes(t, note), false, ReasonRunNoUpstream, 1)
		runGit(t, root, "init", "-q", "--bare", "-b", "main", "fresh.git")
		runGit(t, fresh, "remote", "add", "origin", filepath.Join(root, "fresh.git"))
		runGit(t, fresh, "push", "-q", "-u", "origin", "main")
		expect(t, changes(t, note), true, ReasonRunClean, 1)
	})

	t.Run("[TC-PDAGENT-267] a stash left behind, a commit at another worktree's HEAD, and HEAD's own commits", func(t *testing.T) {
		work, root := upstreamed(t)
		// Someone's stash and someone's commit in a detached worktree, both from before the run.
		put(t, work, "a.txt", "someone's\n")
		runGit(t, work, "stash", "push", "-q")
		theirs := filepath.Join(root, "theirs")
		runGit(t, work, "worktree", "add", "-q", "--detach", theirs)
		put(t, theirs, "t.txt", "theirs\n")
		runGit(t, theirs, "add", "t.txt")
		runGit(t, theirs, "commit", "-q", "-m", "theirs")
		note := noted(t, work)
		if !note.TipsAll || len(note.Tips) != 3 {
			t.Fatalf("tips = %v, all = %v; want main, the stash entry and the worktree's HEAD", note.Tips, note.TipsAll)
		}
		expect(t, changes(t, note), true, ReasonRunClean, 0)

		// The run stashed an edit and a new file and left them there.
		put(t, work, "a.txt", "the run's\n")
		put(t, work, "new.txt", "new\n")
		runGit(t, work, "stash", "push", "-q", "--include-untracked")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 2)
		runGit(t, work, "stash", "pop", "-q")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 2)
		runGit(t, work, "checkout", "-q", "--", "a.txt")
		if err := os.Remove(filepath.Join(work, "new.txt")); err != nil {
			t.Fatal(err)
		}
		expect(t, changes(t, note), true, ReasonRunClean, 0)

		// The run committed in a worktree of its own on a detached HEAD and kept it.
		mine := filepath.Join(root, "mine")
		runGit(t, work, "worktree", "add", "-q", "--detach", mine)
		put(t, mine, "m.txt", "the run's\n")
		runGit(t, mine, "add", "m.txt")
		runGit(t, mine, "commit", "-q", "-m", "mine")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 1)
		runGit(t, work, "worktree", "remove", "--force", mine)
		expect(t, changes(t, note), true, ReasonRunClean, 0)

		// Commits at HEAD count even when they put the files back: nothing else holds them.
		runGit(t, work, "checkout", "-q", "--detach")
		put(t, work, "a.txt", "for a moment\n")
		runGit(t, work, "commit", "-q", "-am", "moment")
		runGit(t, work, "revert", "--no-edit", "HEAD")
		expect(t, changes(t, note), false, ReasonRunUnpushed, 1)
		// Left behind on a checkout, only HEAD's reflog has them: not counted (an amend
		// or a rebase leaves the same).
		runGit(t, work, "checkout", "-q", "main")
		expect(t, changes(t, note), true, ReasonRunClean, 0)

		// Noted in a linked worktree: a commit the main worktree's detached HEAD was
		// put on counts while nothing says who made it.
		fromTheirs := noted(t, theirs)
		tree := strings.TrimSpace(runGit(t, work, "rev-parse", "HEAD^{tree}"))
		runGit(t, work, "checkout", "-q", "--detach", strings.TrimSpace(runGit(t, work, "commit-tree", "-p", "HEAD", "-m", "no reflog", tree)))
		expect(t, changes(t, fromTheirs), false, ReasonRunUnpushed, 1)
	})

	t.Run("[TC-PDAGENT-267] a note keeps 1,000 held commits; past them it keeps none and cannot tell", func(t *testing.T) {
		work, _ := upstreamed(t)
		branches(t, work, 0, 999)
		note := noted(t, work)
		if !note.TipsAll || len(note.Tips) != 1000 {
			t.Fatalf("%d tips, all = %v; want main and 999 branches, all kept", len(note.Tips), note.TipsAll)
		}
		expect(t, changes(t, note), true, ReasonRunClean, 0)
		// One more branch since: the run's, and on no remote.
		branches(t, work, 999, 1)
		expect(t, changes(t, note), false, ReasonRunUnpushed, 1)
		// Past the bound the note keeps no commit, and any commit off every remote is undecided.
		note = noted(t, work)
		if note.TipsAll || note.Tips != nil {
			t.Fatalf("%d tips, all = %v; want none past the bound", len(note.Tips), note.TipsAll)
		}
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)

		// More than 1,000 stash entries: a run that changed nothing cannot be told apart either,
		// and the check says so rather than failing.
		stashed, _ := upstreamed(t)
		head := strings.TrimSpace(runGit(t, stashed, "rev-parse", "HEAD"))
		runGit(t, stashed, "update-ref", "refs/stash", head)
		var reflog strings.Builder
		for i := 0; i <= 1000; i++ {
			reflog.WriteString(strings.Repeat("0", 40) + " " + head + " t <t@t> 1700000000 +0000\tWIP on main\n")
		}
		if err := os.MkdirAll(filepath.Join(stashed, ".git", "logs", "refs"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stashed, ".git", "logs", "refs", "stash"), []byte(reflog.String()), 0o600); err != nil {
			t.Fatal(err)
		}
		note = noted(t, stashed)
		if note.TipsAll {
			t.Fatalf("%d tips, all = %v past 1,000 stash entries", len(note.Tips), note.TipsAll)
		}
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)
	})
}

// branches makes count one-commit branches off main, many/<from> onwards, each
// a distinct commit, on no remote.
func branches(t *testing.T, work string, from, count int) {
	t.Helper()
	main := strings.TrimSpace(runGit(t, work, "rev-parse", "main"))
	var stream strings.Builder
	for i := from; i < from+count; i++ {
		message := "branch " + strconv.Itoa(i) + "\n"
		stream.WriteString("commit refs/heads/many/" + strconv.Itoa(i) + "\ncommitter t <t@t> 1700000000 +0000\ndata " + strconv.Itoa(len(message)) + "\n" + message + "from " + main + "\n\n")
	}
	command := exec.Command("git", "-C", work, "fast-import", "--quiet")
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "GIT_") {
			command.Env = append(command.Env, entry)
		}
	}
	command.Env = append(command.Env, "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	command.Stdin = strings.NewReader(stream.String())
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("fast-import: %v\n%s", err, output)
	}
}

func TestRunNoteMissing(t *testing.T) {
	t.Run("[TC-PDAGENT-268] no note, a bad note, another session's note: cannot tell; outside a repository says so", func(t *testing.T) {
		work, _ := upstreamed(t)
		put(t, work, "a.txt", "the run's\n")
		rule := runRule()
		ctx := context.Background()
		expect(t, runChanges(ctx, rule, RunNote{Err: ErrNoteUnreadable, Backend: "tmux", Session: "$1"}), false, ReasonRunStartUnknown, -1)
		note := noted(t, work)
		expect(t, runChanges(ctx, rule, RunNote{Note: &note, Backend: "tmux", Session: "$2"}), false, ReasonRunStartUnknown, -1)
		expect(t, runChanges(ctx, rule, RunNote{Note: &note, Backend: "native", Session: "$1"}), false, ReasonRunStartUnknown, -1)

		store := NoteStore{Dir: filepath.Join(t.TempDir(), "run-notes")}
		id := "0d2f4b6a-8c1e-4f3a-9b7d-5e6f7a8b9c0d"
		if err := store.Write(id, note, time.Now()); err != nil {
			t.Fatal(err)
		}
		// Read by a new store, as after a restart.
		again, err := NoteStore{Dir: store.Dir}.Read(strings.ToUpper(id))
		if err != nil || again.Head != note.Head {
			t.Fatalf("after a restart: %v %+v", err, again)
		}
		file := filepath.Join(store.Dir, id+".json")
		data, _ := os.ReadFile(file)
		for name, broken := range map[string]string{
			"truncated": string(data[:len(data)/2]),
			"version":   strings.Replace(string(data), `"v":2`, `"v":1`, 1),
			"empty":     "",
		} {
			put(t, store.Dir, id+".json", broken)
			if _, err := store.Read(id); err == nil {
				t.Errorf("%s note was read", name)
			}
		}
		for _, id := range []string{"../escape", "", "not-a-guid"} {
			if _, err := store.Read(id); err == nil {
				t.Errorf("id %q was read", id)
			}
		}
		if _, err := store.Read("6f0b8c1e-2a1d-4c3b-9e8f-0a1b2c3d4e5f"); err == nil {
			t.Error("a note that was never written was read")
		}

		outside := t.TempDir()
		plain := noted(t, outside)
		if plain.Repository {
			t.Fatalf("note = %+v", plain)
		}
		expect(t, changes(t, plain), false, ReasonNotARepository, -1)
		if _, ok := TakeNote(ctx, "relative/folder", DefaultNoteLimits, time.Now()); ok {
			t.Error("a relative folder was noted")
		}
	})
}

func TestRunNotePrune(t *testing.T) {
	t.Run("[TC-PDAGENT-270] notes past a day go, and past 256 the oldest go", func(t *testing.T) {
		store := NoteStore{Dir: filepath.Join(t.TempDir(), "run-notes")}
		now := time.Now()
		note := Note{V: NoteVersion}
		id := func(i int) string {
			return "0d2f4b6a-8c1e-4f3a-9b7d-" + strings.Repeat("0", 12-len(strconv.Itoa(i))) + strconv.Itoa(i)
		}
		for i := range noteMaxCount + 4 {
			if err := store.Write(id(i), note, now); err != nil {
				t.Fatal(err)
			}
			at := now.Add(-time.Duration(noteMaxCount+4-i) * time.Minute)
			if i == 0 {
				at = now.Add(-NoteMaxAge - time.Minute)
			}
			if err := os.Chtimes(filepath.Join(store.Dir, id(i)+".json"), at, at); err != nil {
				t.Fatal(err)
			}
		}
		store.Prune(now)
		entries, _ := os.ReadDir(store.Dir)
		if len(entries) != noteMaxCount {
			t.Fatalf("%d notes kept, want %d", len(entries), noteMaxCount)
		}
		for _, gone := range []int{0, 1, 2, 3} {
			if _, err := store.Read(id(gone)); err == nil {
				t.Errorf("note %d was kept", gone)
			}
		}
		if _, err := store.Read(id(noteMaxCount + 3)); err != nil {
			t.Error("the newest note went")
		}
		// A note past its age is not read, even before it is pruned.
		old := now.Add(-NoteMaxAge - time.Minute)
		if err := os.Chtimes(filepath.Join(store.Dir, id(noteMaxCount+3)+".json"), old, old); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Read(id(noteMaxCount + 3)); err == nil {
			t.Error("a note past a day was read")
		}
		encoded, _ := json.Marshal(note)
		if strings.Contains(string(encoded), "/") {
			t.Fatalf("an empty note holds a path: %s", encoded)
		}
	})
}
