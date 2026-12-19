package check

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// byRun runs git as the run does, a few seconds after the note: the reflog
// entries it writes are after the note's second, as a CLI's always are (it
// starts after the note and works for a while), and those of the fixture's
// setup are not.
func byRun(t *testing.T, dir string, args ...string) {
	t.Helper()
	gitAt(t, 5, dir, args...)
}

// before runs git as somebody did a minute before the note.
func before(t *testing.T, dir string, args ...string) {
	t.Helper()
	gitAt(t, -60, dir, args...)
	if args[0] != "worktree" {
		return
	}
	made, err := filepath.Glob(filepath.Join(strings.TrimSpace(runGit(t, dir, "rev-parse", "--path-format=absolute", "--git-common-dir")), "worktrees", "*", "commondir"))
	if err != nil || len(made) == 0 {
		t.Fatalf("no worktree of %s: %v", dir, err)
	}
	for _, file := range made {
		then := time.Now().Add(-time.Minute)
		if err := os.Chtimes(file, then, then); err != nil {
			t.Fatal(err)
		}
	}
}

// gitAt runs git with its clock seconds from now.
func gitAt(t *testing.T, seconds int64, dir string, args ...string) {
	t.Helper()
	gitOn(t, time.Now().Unix()+seconds, dir, args...)
}

// gitOn runs git with its clock at that second.
func gitOn(t *testing.T, second int64, dir string, args ...string) {
	t.Helper()
	command := exec.Command("git", append([]string{"-C", dir}, args...)...)
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "GIT_") {
			command.Env = append(command.Env, entry)
		}
	}
	when := "@" + strconv.FormatInt(second, 10) + " +0000"
	command.Env = append(command.Env, "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t",
		"GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_DATE="+when, "GIT_COMMITTER_DATE="+when)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, output)
	}
}

// own is a verdict's own commits, -1 when it does not say.
func own(verdict protocol.SessionCheckVerdict) int {
	if verdict.Own == nil {
		return -1
	}
	return *verdict.Own
}

// expectOwn checks a verdict and its own commits (-1: absent).
func expectOwn(t *testing.T, got protocol.SessionCheckVerdict, passed bool, reason string, count, mine int) {
	t.Helper()
	expect(t, got, passed, reason, count)
	if own(got) != mine {
		t.Fatalf("%s: own = %d, want %d", reason, own(got), mine)
	}
}

func TestRunOwnCommits(t *testing.T) {
	t.Run("[TC-PDFLOW-713] a commit of its own is counted, pushed or not, on a new branch too", func(t *testing.T) {
		work, _ := upstreamed(t)
		note := noted(t, work)
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
		put(t, work, "a.txt", "the run's\n")
		byRun(t, work, "commit", "-q", "-am", "run")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 1)
		byRun(t, work, "push", "-q")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 1, 1)

		work, _ = upstreamed(t)
		note = noted(t, work)
		byRun(t, work, "checkout", "-q", "-b", "fix")
		put(t, work, "b.txt", "b\n")
		byRun(t, work, "add", "b.txt")
		byRun(t, work, "commit", "-q", "-m", "b")
		expectOwn(t, changes(t, note), false, ReasonRunNoUpstream, 1, 1)
	})

	t.Run("[TC-PDFLOW-713] an amend and a rebase of its own commit keep it its own", func(t *testing.T) {
		work, root := upstreamed(t)
		note := noted(t, work)
		put(t, work, "a.txt", "the run's\n")
		byRun(t, work, "commit", "-q", "-am", "run")
		put(t, work, "a.txt", "the run's, amended\n")
		byRun(t, work, "commit", "-q", "--amend", "-am", "run, amended")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 2)

		// Someone pushed meanwhile; the run rebases its commit on top and pushes.
		runGit(t, root, "clone", "-q", filepath.Join(root, "up.git"), "other")
		other := filepath.Join(root, "other")
		put(t, other, "keep.txt", "someone's\n")
		runGit(t, other, "commit", "-q", "-am", "someone")
		runGit(t, other, "push", "-q")
		byRun(t, work, "pull", "-q", "--rebase")
		byRun(t, work, "push", "-q")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 2, 2)
	})

	t.Run("[TC-PDFLOW-713] work only put aside in a stash, or a commit beside a stash, is not vouched for", func(t *testing.T) {
		work, _ := upstreamed(t)
		// Someone's stash from before the run is not the run's.
		put(t, work, "keep.txt", "someone's\n")
		runGit(t, work, "stash", "push", "-q")
		note := noted(t, work)
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)

		put(t, work, "a.txt", "the run's\n")
		put(t, work, "new.txt", "new\n")
		byRun(t, work, "stash", "push", "-q", "--include-untracked")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 2, -1)

		put(t, work, "b.txt", "the run's, committed\n")
		byRun(t, work, "add", "b.txt")
		byRun(t, work, "commit", "-q", "-m", "run")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, -1)
		byRun(t, work, "push", "-q")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 2, -1)
		// Taken back out and committed: nothing is aside any more.
		byRun(t, work, "stash", "pop", "-q")
		byRun(t, work, "add", "a.txt", "new.txt")
		byRun(t, work, "commit", "-q", "-m", "the rest")
		byRun(t, work, "push", "-q")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 3, 2)
	})

	t.Run("[TC-PDFLOW-713] a pull, a checkout or a reset to somebody else's commits is no commit of its own", func(t *testing.T) {
		work, root := upstreamed(t)
		runGit(t, root, "clone", "-q", filepath.Join(root, "up.git"), "other")
		other := filepath.Join(root, "other")
		put(t, other, "keep.txt", "someone's\n")
		runGit(t, other, "commit", "-q", "-am", "someone")
		runGit(t, other, "push", "-q")
		runGit(t, other, "checkout", "-q", "-b", "theirs")
		put(t, other, "t.txt", "theirs\n")
		runGit(t, other, "add", "t.txt")
		runGit(t, other, "commit", "-q", "-m", "theirs")
		runGit(t, other, "push", "-q", "origin", "theirs")
		runGit(t, work, "fetch", "-q")
		note := noted(t, work)

		byRun(t, work, "pull", "-q", "--ff-only")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 1, 0)
		byRun(t, work, "checkout", "-q", "theirs")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 2, 0)
		byRun(t, work, "checkout", "-q", "main")
		byRun(t, work, "reset", "-q", "--hard", "origin/theirs")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 0)
	})

	t.Run("[TC-PDFLOW-713] a merge git concluded is not its own; one it committed after an edit is", func(t *testing.T) {
		work, root := upstreamed(t)
		runGit(t, root, "clone", "-q", filepath.Join(root, "up.git"), "other")
		other := filepath.Join(root, "other")
		runGit(t, other, "checkout", "-q", "-b", "theirs")
		put(t, other, "t.txt", "theirs\n")
		runGit(t, other, "add", "t.txt")
		runGit(t, other, "commit", "-q", "-m", "theirs")
		runGit(t, other, "push", "-q", "origin", "theirs")
		runGit(t, work, "fetch", "-q")
		note := noted(t, work)

		byRun(t, work, "merge", "-q", "--no-ff", "-m", "merge theirs", "origin/theirs")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 0)
		byRun(t, work, "reset", "-q", "--hard", "origin/main")
		byRun(t, work, "merge", "-q", "--no-ff", "--no-commit", "origin/theirs")
		put(t, work, "a.txt", "the run's, in the merge\n")
		byRun(t, work, "add", "a.txt")
		byRun(t, work, "commit", "-q", "-m", "merge theirs, fixed")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 2, 1)
	})

	t.Run("[TC-PDFLOW-713] a commit beside a file it could not decide is not vouched for", func(t *testing.T) {
		work, _ := upstreamed(t)
		put(t, work, "keep.txt", "someone's, larger than the note hashes\n")
		limits := DefaultNoteLimits
		limits.FileBytes = 4
		note, _ := TakeNote(t.Context(), work, limits, time.Now())
		note.Backend, note.Session = "tmux", "$1"
		put(t, work, "a.txt", "the run's\n")
		byRun(t, work, "commit", "-q", "-m", "run", "a.txt")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, -1)
	})

	t.Run("[TC-PDFLOW-713] with no reflog of HEAD it cannot say", func(t *testing.T) {
		work, _ := upstreamed(t)
		runGit(t, work, "config", "core.logAllRefUpdates", "false")
		if err := os.RemoveAll(filepath.Join(work, ".git", "logs")); err != nil {
			t.Fatal(err)
		}
		note := noted(t, work)
		put(t, work, "a.txt", "the run's\n")
		byRun(t, work, "commit", "-q", "-am", "run")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, -1)
	})
}

// commitIn adds a worktree on a new branch and commits a file there, as the run
// does a few seconds after the note.
func commitIn(t *testing.T, work, dir, branch, file string) {
	t.Helper()
	byRun(t, work, "worktree", "add", "-q", "-b", branch, dir)
	put(t, dir, file, file+"\n")
	byRun(t, dir, "add", file)
	byRun(t, dir, "commit", "-q", "-m", file)
}

func TestOwnCommitsOfThisWorktree(t *testing.T) {
	t.Run("[TC-PDAGENT-389] a commit of another worktree or the main checkout is not the run's own", func(t *testing.T) {
		work, root := upstreamed(t)
		other := filepath.Join(root, "other")
		before(t, work, "worktree", "add", "-q", "-b", "other", other)
		note := noted(t, work)
		put(t, other, "o.txt", "somebody's\n")
		byRun(t, other, "add", "o.txt")
		byRun(t, other, "commit", "-q", "-m", "other")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)

		// The run is in a linked worktree; a person commits in the main checkout.
		main, root := upstreamed(t)
		mine := filepath.Join(root, "mine")
		before(t, main, "worktree", "add", "-q", "-b", "mine", mine)
		note = noted(t, mine)
		put(t, main, "m.txt", "a person's\n")
		byRun(t, main, "add", "m.txt")
		byRun(t, main, "commit", "-q", "-m", "main")
		expectOwn(t, changes(t, note), true, ReasonRunClean, 0, 0)
	})

	t.Run("[TC-PDAGENT-390] one commit of the run beside two of another worktree counts one", func(t *testing.T) {
		work, root := upstreamed(t)
		other := filepath.Join(root, "other")
		before(t, work, "worktree", "add", "-q", "-b", "other", other)
		note := noted(t, work)
		put(t, work, "a.txt", "the run's\n")
		byRun(t, work, "commit", "-q", "-am", "run")
		for _, file := range []string{"o1.txt", "o2.txt"} {
			put(t, other, file, file+"\n")
			byRun(t, other, "add", file)
			byRun(t, other, "commit", "-q", "-m", file)
		}
		got := changes(t, note)
		if got.Reason != ReasonRunUnpushed || own(got) != 1 {
			t.Fatalf("reason %s, own %d, want %s and 1", got.Reason, own(got), ReasonRunUnpushed)
		}
	})

	t.Run("[TC-PDAGENT-391] a worktree made after the note is not counted, the run's own included", func(t *testing.T) {
		work, root := upstreamed(t)
		note := noted(t, work)
		commitIn(t, work, filepath.Join(root, "late"), "late", "l.txt")
		expectOwn(t, changes(t, note), false, ReasonRunUnpushed, 1, 0)
	})
}
