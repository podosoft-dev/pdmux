package check

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// beside is upstreamed with a second worktree, on a branch of its own, that was
// there before the note: (the run's folder, the other one, root of both).
func beside(t *testing.T) (string, string, string) {
	t.Helper()
	work, root := upstreamed(t)
	other := filepath.Join(root, "other")
	before(t, work, "worktree", "add", "-q", "-b", "fix/other", other)
	return work, other, root
}

// commits makes one commit of a new file in dir, during the run.
func commits(t *testing.T, dir, file string) {
	t.Helper()
	put(t, dir, file, file+"\n")
	byRun(t, dir, "add", file)
	byRun(t, dir, "commit", "-q", "-m", file)
}

func TestRunChangesOfThisWorktree(t *testing.T) {
	t.Run("[TC-PDAUTO-453] what another worktree committed, amended, rebased or merged is not the run's", func(t *testing.T) {
		work, other, root := beside(t)
		// A detached one too, and a branch somebody made in it.
		detached := filepath.Join(root, "detached")
		before(t, work, "worktree", "add", "-q", "--detach", detached)
		note := noted(t, work)

		commits(t, other, "o1.txt")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		put(t, other, "o1.txt", "amended\n")
		byRun(t, other, "commit", "-q", "--amend", "-am", "amended")
		commits(t, other, "o2.txt")
		commits(t, detached, "d1.txt")
		byRun(t, detached, "checkout", "-q", "-b", "theirs")
		commits(t, detached, "d2.txt")
		byRun(t, other, "rebase", "-q", "theirs")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		byRun(t, detached, "checkout", "-q", "--detach", "main")
		commits(t, detached, "d3.txt")
		byRun(t, detached, "cherry-pick", "theirs~1")
		byRun(t, detached, "revert", "--no-edit", "HEAD")
		byRun(t, detached, "merge", "-q", "--no-ff", "-m", "both", "fix/other")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)

		// The run's own beside them is the only one counted, until it is pushed.
		commits(t, work, "mine.txt")
		byRun(t, work, "checkout", "-q", "-b", "mine")
		byRun(t, work, "checkout", "-q", "main")
		byRun(t, work, "reset", "-q", "--hard", "origin/main")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 1)
		byRun(t, work, "push", "-q", "origin", "mine")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 1)
	})

	t.Run("[TC-PDAUTO-453] the run's commits on other branches count, amended and rebased too", func(t *testing.T) {
		work, other, _ := beside(t)
		before(t, work, "branch", "there")
		note := noted(t, work)
		// On a branch that was there before, and on one of its own.
		byRun(t, work, "checkout", "-q", "there")
		commits(t, work, "a1.txt")
		byRun(t, work, "checkout", "-q", "-b", "new", "main")
		commits(t, work, "a2.txt")
		put(t, work, "a2.txt", "amended\n")
		byRun(t, work, "commit", "-q", "--amend", "-am", "a2, amended")
		byRun(t, work, "checkout", "-q", "main")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 2, 3)
		// Rebased onto what another worktree made: what is below stays somebody's.
		commits(t, other, "o.txt")
		byRun(t, work, "rebase", "-q", "fix/other", "new")
		byRun(t, work, "checkout", "-q", "main")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 2, 3)
		byRun(t, work, "push", "-q", "origin", "there")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 3)
		byRun(t, work, "branch", "-q", "-D", "new")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 3)
		// Another worktree that only moved onto the run's commit did not make it.
		byRun(t, work, "checkout", "-q", "-b", "last")
		commits(t, work, "a3.txt")
		byRun(t, work, "checkout", "-q", "main")
		byRun(t, other, "reset", "-q", "--hard", "main")
		byRun(t, other, "merge", "-q", "--ff-only", "last")
		byRun(t, other, "reset", "-q", "--hard", "main")
		byRun(t, other, "cherry-pick", "--ff", "last")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 4)
	})

	t.Run("[TC-PDAUTO-453] a run on a detached HEAD in a linked worktree answers for that worktree", func(t *testing.T) {
		work, other, _ := beside(t)
		before(t, other, "checkout", "-q", "--detach")
		note := noted(t, other)
		commits(t, work, "person.txt")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		commits(t, other, "mine.txt")
		expectOwn(t, changes(t, note), false, ReasonRunNoUpstream, 1, 1)
		byRun(t, other, "branch", "kept")
		byRun(t, other, "checkout", "-q", "--detach", "origin/main")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 1)
	})

	t.Run("[TC-PDAUTO-453] a clone without a remote", func(t *testing.T) {
		work, other, _ := beside(t)
		before(t, work, "remote", "remove", "origin")
		note := noted(t, work)
		commits(t, other, "o.txt")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		byRun(t, work, "checkout", "-q", "-b", "mine")
		commits(t, work, "m.txt")
		expectOwn(t, changes(t, note), false, ReasonRunNoUpstream, 1, 1)
		byRun(t, work, "checkout", "-q", "main")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 1)
	})

	t.Run("[TC-PDAUTO-453] a commit made in both folders is the run's", func(t *testing.T) {
		// The same change on the same commit at the same second is the same commit.
		work, other, _ := beside(t)
		note := noted(t, work)
		second := time.Now().Unix() + 5
		for _, dir := range []string{other, work} {
			put(t, dir, "both.txt", "both\n")
			gitOn(t, second, dir, "add", "both.txt")
			gitOn(t, second, dir, "commit", "-q", "-m", "both")
		}
		if mine, theirs := runGit(t, work, "rev-parse", "HEAD"), runGit(t, other, "rev-parse", "HEAD"); mine != theirs {
			t.Fatalf("not one commit: %s%s", mine, theirs)
		}
		// On the run's branch it would count as that alone.
		byRun(t, work, "reset", "-q", "--hard", "HEAD~1")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 1)
	})

	t.Run("[TC-PDAUTO-453] it counts a commit nothing shows another worktree made", func(t *testing.T) {
		// Made in a worktree that came after the note, by the run or by anybody.
		work, other, root := beside(t)
		note := noted(t, work)
		commitIn(t, work, filepath.Join(root, "late"), "late", "l.txt")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 0)
		// A worktree from before that only moved onto it does not say who made it.
		byRun(t, other, "cherry-pick", "--ff", "late")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 0)

		// Made in a worktree that is gone, with its reflog.
		work, other, _ = beside(t)
		note = noted(t, work)
		commits(t, other, "o.txt")
		byRun(t, work, "worktree", "remove", other)
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 0)

		// Made in a worktree whose reflog was thrown away.
		work, other, _ = beside(t)
		note = noted(t, work)
		commits(t, other, "o.txt")
		for _, log := range []string{"worktrees/other/logs/HEAD", "logs/refs/heads/fix/other"} {
			if err := os.Remove(filepath.Join(work, ".git", log)); err != nil {
				t.Fatal(err)
			}
		}
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 0)

		// Made by git's plumbing, and then checked out somewhere else.
		work, other, _ = beside(t)
		note = noted(t, work)
		tree := strings.TrimSpace(runGit(t, work, "rev-parse", "HEAD^{tree}"))
		made := strings.TrimSpace(runGit(t, work, "commit-tree", "-p", "HEAD", "-m", "plumbing", tree))
		byRun(t, other, "reset", "-q", "--hard", made)
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 0)

		// A note that does not know every commit held before cannot tell at all.
		work, other, _ = beside(t)
		note = noted(t, work)
		note.Tips, note.TipsAll = nil, false
		commits(t, other, "o.txt")
		expectOwn(t, changes(t, note), false, ReasonRunStartPartial, 1, -1)
	})
}

// A worktree the run made is known by the file git wrote then, and answers for
// the files left in it.
func TestRunLaterWorktrees(t *testing.T) {
	t.Run("[TC-PDAUTO-462] a commit with an old date in a worktree the run made is still the run's", func(t *testing.T) {
		work, root := upstreamed(t)
		note := noted(t, work)
		late := filepath.Join(root, "late")
		gitAt(t, -3600, work, "worktree", "add", "-q", "-b", "late", late)
		put(t, late, "l.txt", "lost\n")
		gitAt(t, -3600, late, "add", "l.txt")
		gitAt(t, -3600, late, "commit", "-q", "-m", "late")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 0)
	})

	t.Run("[TC-PDAUTO-462] a worktree from before keeps its commits whatever their dates say", func(t *testing.T) {
		work, other, _ := beside(t)
		note := noted(t, work)
		if err := os.Remove(filepath.Join(work, ".git", "worktrees", "other", "logs", "HEAD")); err != nil {
			t.Fatal(err)
		}
		commits(t, other, "o.txt")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
	})

	t.Run("[TC-PDAUTO-462] files left in a worktree made since the note are not clean", func(t *testing.T) {
		work, other, root := beside(t)
		note := noted(t, work)
		late := filepath.Join(root, "late")
		byRun(t, work, "worktree", "add", "-q", "-b", "late", late)
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		// In the one from before they are somebody's.
		put(t, other, "o.txt", "somebody's\n")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		put(t, late, "a.txt", "changed\n")
		put(t, late, "new.txt", "new\n")
		expect(t, changes(t, note), false, ReasonRunUncommitted, 2)

		// Gone with its files: nothing is left there to look at.
		if err := os.RemoveAll(late); err != nil {
			t.Fatal(err)
		}
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		// A folder that is no worktree any more cannot be told.
		if err := os.Mkdir(late, 0o755); err != nil {
			t.Fatal(err)
		}
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)
	})

	// made has the run make the worktree late in root.
	made := func(t *testing.T, work, root string) string {
		t.Helper()
		late := filepath.Join(root, "late")
		byRun(t, work, "worktree", "add", "-q", "-b", "late", late)
		return late
	}

	t.Run("[TC-PDAUTO-462] the worktree another session's run started in is that run's", func(t *testing.T) {
		work, root := upstreamed(t)
		note := noted(t, work)
		late := made(t, work, root)
		theirs := noted(t, late)
		put(t, late, "new.txt", "new\n")
		store := NoteStore{Dir: filepath.Join(root, "notes")}
		// Noted for the same session, it is this run's.
		keep(t, store, 1, "$1", theirs)
		expect(t, against(t, note, store), false, ReasonRunUncommitted, 1)
		keep(t, store, 1, "$2", theirs)
		expectOwn(t, against(t, note, store), true, ReasonRunClean, 0, 0)

		// Noted in the very second git made the worktree.
		info, err := os.Stat(filepath.Join(work, ".git", "worktrees", "late", "commondir"))
		if err != nil {
			t.Fatal(err)
		}
		theirs.At = info.ModTime().Unix() * 1000
		keep(t, store, 1, "$2", theirs)
		expectOwn(t, against(t, note, store), true, ReasonRunClean, 0, 0)
	})

	t.Run("[TC-PDAUTO-462] a note of an earlier worktree in the same folder takes nothing off the run", func(t *testing.T) {
		work, root := upstreamed(t)
		late := made(t, work, root)
		theirs := noted(t, late)
		theirs.At -= 3_600_000
		byRun(t, work, "worktree", "remove", late)
		byRun(t, work, "branch", "-q", "-D", "late")
		store := NoteStore{Dir: filepath.Join(root, "notes")}
		keep(t, store, 1, "$2", theirs)

		note := noted(t, work)
		put(t, made(t, work, root), "lost.txt", "lost\n")
		expect(t, against(t, note, store), false, ReasonRunUncommitted, 1)
	})

	t.Run("[TC-PDAUTO-462] what the run left before another session started in the worktree still counts", func(t *testing.T) {
		work, root := upstreamed(t)
		note := noted(t, work)
		late := made(t, work, root)
		put(t, late, "lost.txt", "lost\n")
		store := NoteStore{Dir: filepath.Join(root, "notes")}
		keep(t, store, 1, "$2", noted(t, late))
		expect(t, against(t, note, store), false, ReasonRunUncommitted, 1)
		put(t, late, "theirs.txt", "theirs\n")
		expect(t, against(t, note, store), false, ReasonRunUncommitted, 1)
		if err := os.Remove(filepath.Join(late, "lost.txt")); err != nil {
			t.Fatal(err)
		}
		expectOwn(t, against(t, note, store), true, ReasonRunClean, 0, 0)
	})

	t.Run("[TC-PDAUTO-462] of several sessions noted in the worktree the first one decides", func(t *testing.T) {
		work, root := upstreamed(t)
		note := noted(t, work)
		late := made(t, work, root)
		first := noted(t, late)
		put(t, late, "theirs.txt", "the first session's\n")
		later := noted(t, late)
		later.At = first.At + 1
		store := NoteStore{Dir: filepath.Join(root, "notes")}
		// Read in the order of their names: the first one in the middle.
		keep(t, store, 1, "$2", later)
		keep(t, store, 2, "$3", first)
		keep(t, store, 3, "$4", later)
		expectOwn(t, against(t, note, store), true, ReasonRunClean, 0, 0)
	})

	t.Run("[TC-PDAUTO-462] a note that could not list every file there cannot tell whose the others are", func(t *testing.T) {
		work, root := upstreamed(t)
		note := noted(t, work)
		late := made(t, work, root)
		theirs := noted(t, late)
		theirs.Complete = false
		store := NoteStore{Dir: filepath.Join(root, "notes")}
		keep(t, store, 1, "$2", theirs)
		expectOwn(t, against(t, note, store), true, ReasonRunClean, 0, 0)
		put(t, late, "somebody.txt", "somebody's\n")
		expect(t, against(t, note, store), false, ReasonRunStartPartial, 1)
	})

	t.Run("[TC-PDAUTO-462] another repository around it does not answer for a worktree without its .git", func(t *testing.T) {
		work, root := upstreamed(t)
		outer := filepath.Join(root, "outer")
		runGit(t, root, "init", "-q", "-b", "main", "outer")
		put(t, outer, ".git/info/exclude", "*\n")
		note := noted(t, work)
		late := made(t, work, outer)
		put(t, late, "lost.txt", "lost\n")
		if err := os.Remove(filepath.Join(late, ".git")); err != nil {
			t.Fatal(err)
		}
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)
	})

	t.Run("[TC-PDAUTO-462] a worktree git's files about it do not tell of is not taken as somebody's", func(t *testing.T) {
		// When it was made is unknown: it may be the run's.
		work, other, root := beside(t)
		note := noted(t, work)
		commits(t, other, "o.txt")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		if err := os.Remove(filepath.Join(work, ".git", "worktrees", "other", "commondir")); err != nil {
			t.Fatal(err)
		}
		expect(t, changes(t, note), false, ReasonRunUnpushed, 1)

		// Where it is is unknown: what it holds cannot be told.
		work, root = upstreamed(t)
		note = noted(t, work)
		made(t, work, root)
		if err := os.Remove(filepath.Join(work, ".git", "worktrees", "late", "gitdir")); err != nil {
			t.Fatal(err)
		}
		expect(t, changes(t, note), false, ReasonRunStartPartial, 1)
	})

	t.Run("[TC-PDAUTO-462] a worktree reached through a link is the folder its own note names", func(t *testing.T) {
		work, root := upstreamed(t)
		note := noted(t, work)
		if err := os.Mkdir(filepath.Join(root, "then"), 0o755); err != nil {
			t.Fatal(err)
		}
		made(t, work, filepath.Join(root, "then"))
		// Its folder moved, and a link was left where git noted it.
		if err := os.Rename(filepath.Join(root, "then"), filepath.Join(root, "now")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("now", filepath.Join(root, "then")); err != nil {
			t.Fatal(err)
		}
		late := filepath.Join(root, "now", "late")
		store := NoteStore{Dir: filepath.Join(root, "notes")}
		keep(t, store, 1, "$2", noted(t, late))
		put(t, late, "theirs.txt", "theirs\n")
		expectOwn(t, against(t, note, store), true, ReasonRunClean, 0, 0)
	})
}

// keep writes the note as the one kept for a dispatch to the session.
func keep(t *testing.T, store NoteStore, dispatch int, session string, note Note) {
	t.Helper()
	note.Session = session
	if err := store.Write(fmt.Sprintf("00000000-0000-4000-8000-%012d", dispatch), note, time.Now()); err != nil {
		t.Fatal(err)
	}
}

// against is changes with the notes other sessions keep in store.
func against(t *testing.T, note Note, store NoteStore) protocol.SessionCheckVerdict {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	return runChanges(ctx, runRule(), RunNote{Note: &note, Backend: "tmux", Session: "$1", Others: func(made map[string]int64) map[string]*Note {
		return store.Firsts("tmux", "$1", made)
	}})
}

func TestRunStashesOfThisWorktree(t *testing.T) {
	stash := func(t *testing.T, dir string, args ...string) {
		t.Helper()
		put(t, dir, "a.txt", "put aside in "+filepath.Base(dir)+"\n")
		byRun(t, dir, append([]string{"stash", "push", "-q"}, args...)...)
	}

	t.Run("[TC-PDAUTO-453] a stash another worktree made is not the run's, and the run's is", func(t *testing.T) {
		work, other, _ := beside(t)
		note := noted(t, work)
		stash(t, other)
		stash(t, other, "-m", "my words")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		commits(t, work, "mine.txt")
		byRun(t, work, "push", "-q")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 1, 1)
		stash(t, work)
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, -1)
		byRun(t, work, "stash", "drop", "-q")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 1, 1)
	})

	t.Run("[TC-PDAUTO-453] a stash made on a commit this worktree was never on is not the run's", func(t *testing.T) {
		work, other, _ := beside(t)
		before(t, work, "branch", "shared")
		note := noted(t, work)
		// The run was on the branch before the other worktree took it and went on.
		byRun(t, work, "checkout", "-q", "shared")
		byRun(t, work, "checkout", "-q", "main")
		byRun(t, other, "checkout", "-q", "shared")
		commits(t, other, "o.txt")
		stash(t, other)
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
	})

	t.Run("[TC-PDAUTO-453] the run's stash on every branch it was on counts", func(t *testing.T) {
		for name, there := range map[string]func(work string){
			"a new branch": func(work string) { byRun(t, work, "checkout", "-q", "-b", "fix/new") },
			"a renamed branch": func(work string) {
				byRun(t, work, "checkout", "-q", "-b", "old")
				byRun(t, work, "branch", "-m", "fix/new")
			},
			"a detached HEAD": func(work string) { byRun(t, work, "checkout", "-q", "--detach") },
			"a rebased branch": func(work string) {
				byRun(t, work, "branch", "topic")
				byRun(t, work, "rebase", "-q", "main", "topic")
			},
		} {
			work, other, _ := beside(t)
			note := noted(t, work)
			there(work)
			stash(t, work)
			// The other worktree is on the same commit, and was reset at that second.
			byRun(t, other, "reset", "-q", "--hard")
			byRun(t, work, "checkout", "-q", "main")
			if got := changes(t, note); got.Reason != ReasonRunUnpushed || own(got) != -1 {
				t.Errorf("%s: %s, own %d", name, got.Reason, own(got))
			}
		}
	})

	t.Run("[TC-PDAUTO-453] it counts a stash nothing shows another worktree made", func(t *testing.T) {
		// With a path git leaves no entry in the other worktree's reflog.
		work, other, root := beside(t)
		note := noted(t, work)
		stash(t, other, "--", "a.txt")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, -1)

		// Made in a worktree the run made and removed.
		work, _, root = beside(t)
		note = noted(t, work)
		late := filepath.Join(root, "late")
		byRun(t, work, "worktree", "add", "-q", "-b", "late", late)
		stash(t, late)
		byRun(t, work, "worktree", "remove", "--force", late)
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, -1)

		// From a detached HEAD git leaves no entry either.
		work, other, _ = beside(t)
		before(t, other, "checkout", "-q", "--detach")
		note = noted(t, work)
		stash(t, other)
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, -1)

		// This worktree's own reflog does not go back to the note.
		work, other, _ = beside(t)
		note = noted(t, work)
		byRun(t, work, "checkout", "-q", "-b", "for-a-moment")
		byRun(t, work, "checkout", "-q", "main")
		stash(t, other)
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		log := filepath.Join(work, ".git", "logs", "HEAD")
		entries, err := os.ReadFile(log)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.SplitAfter(string(entries), "\n")
		if err := os.WriteFile(log, []byte(strings.Join(lines[len(lines)-3:], "")), 0o600); err != nil {
			t.Fatal(err)
		}
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, -1)
	})

	t.Run("[TC-PDAUTO-453] an older git names a branch by its last part", func(t *testing.T) {
		logs := headLogs{note: &Note{At: time.Now().UnixMilli(), Head: "c", Branch: "fix/new"}, head: "c"}
		for message, mine := range map[string]bool{
			"WIP on new: 1234567 x": true, "On fix/new: words": true, "WIP on (no branch): 1234567 x": true, "autostash": true,
			"WIP on ew: 1234567 x": false, "On fix: words": false, "WIP on other: new": false,
		} {
			if got := logs.couldStash(logEntry{parent: "c", message: message}); got != mine {
				t.Errorf("%q: %v", message, got)
			}
		}
	})
}
