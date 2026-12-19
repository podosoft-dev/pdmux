package check

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// Whose a commit or a stash entry made since the note is. The repository's
// worktrees share their branches and their stash, so what nobody has pushed may
// be the work of somebody in another worktree. A run answers for what was made
// in its own folder.
//
// ⚠ ONLY EVIDENCE TAKES WORK OFF THE RUN. The HEAD reflog of another worktree
// that was there before the note has to name the commit as made there, and the
// one of this worktree must not. Everything else is counted: a worktree made
// during the run, a worktree that is gone by now, no reflog, a commit another
// clone or git's plumbing brought. Counting somebody's commit asks a person to
// look; leaving out one of the run's says its work is pushed when it is lost.

// madeHere matches the reflog subjects of a commit git made at that worktree's
// HEAD. A subject it does not know is not evidence.
var madeHere = regexp.MustCompile(`^(?:commit(?: \([a-z-]+\))?|cherry-pick|revert|am|(?:rebase|pull[^:]*) \((?:pick|continue|reword|edit|squash|fixup)\)): |^(?:merge|pull)[^:]*: Merge made by `)

// movedOnly ends the subject of an entry that moved HEAD to a commit that was
// already made, possibly in another worktree.
const movedOnly = "fast-forward"

// stashReset is the entry `git stash push` leaves in the HEAD reflog of the
// worktree it put aside the changes of, right after it made the stash entry.
// With a path, --patch or --staged, and on a detached HEAD, it leaves none.
const stashReset = "reset: moving to HEAD"

// stashResetWithin is how many seconds after the stash entry that reset may be.
const stashResetWithin = 60

// stashBranch reads the branch out of a stash entry's own message. A detached
// HEAD is "(no branch)" there, which names none.
var stashBranch = regexp.MustCompile(`^(?:WIP on|On) ([^ :]+): `)

// logEntry is one reflog entry.
type logEntry struct {
	// when is the entry's second, and committed the commit's.
	when, committed int64
	hash, parent    string
	// subject is the entry's, and message the commit's.
	subject, message string
}

func (e logEntry) made() bool {
	return madeHere.MatchString(e.subject) && !strings.HasSuffix(e.subject, movedOnly)
}

// headLogs are the reflogs of the repository's HEADs and of its stash.
type headLogs struct {
	note *Note
	// head is this worktree's commit now.
	head string
	// own is this worktree's HEAD, and stashes the stash, newest entry first.
	own, stashes []logEntry
	// others are the HEADs of the worktrees that were there before the note.
	others [][]logEntry
}

// made is the second the worktree was made, and whether that can be told; the
// main worktree was always there. ⚠ BY THE FILE, NOT BY THE REFLOG: git writes
// commondir once, when it makes the worktree, while the times in a reflog are
// whatever GIT_COMMITTER_DATE said.
func (t otherTree) made() (int64, bool) {
	if t.admin == "" {
		return 0, true
	}
	info, err := os.Lstat(filepath.Join(t.admin, "commondir"))
	if err != nil {
		return 0, false
	}
	return info.ModTime().Unix(), true
}

// since is whether the worktree was made after the note, or whether that cannot
// be told. One of the note's own second may have been made by the run.
func (t otherTree) since(note *Note) bool {
	second, ok := t.made()
	return !ok || second >= note.At/1000
}

// folder is where the worktree's files are, written as git names a top folder.
func (t otherTree) folder() (string, error) {
	link, err := os.ReadFile(filepath.Join(t.admin, "gitdir"))
	if err != nil {
		return "", err
	}
	file := strings.TrimRight(string(link), "\r\n")
	if !filepath.IsAbs(file) {
		file = filepath.Join(t.admin, file)
	}
	folder := filepath.Dir(file)
	if resolved, err := filepath.EvalSymlinks(folder); err == nil {
		folder = resolved
	}
	return filepath.ToSlash(folder), nil
}

// status lists what differs from HEAD in the worktree at folder. ⚠ git looks
// for a repository in the folders above too: in a folder that lost its .git the
// one around it would answer.
func (t otherTree) status(ctx context.Context, folder string) ([]statusEntry, error) {
	g := NewGit(folder)
	output, _, err := g.call(ctx, gitLocalLimit, []string{"rev-parse", "--absolute-git-dir"}, nil)
	if err != nil {
		return nil, err
	}
	answering, err := os.Stat(strings.TrimRight(output, "\r\n"))
	if err != nil {
		return nil, err
	}
	if own, err := os.Stat(t.admin); err != nil || !os.SameFile(own, answering) {
		return nil, errors.New("not the worktree's repository")
	}
	output, _, err = g.call(ctx, gitLocalLimit, statusArgs, nil)
	if err != nil {
		return nil, err
	}
	return parseStatus(output), nil
}

// leftInLaterTrees counts the files that differ from HEAD in the worktrees made
// since the note, and the worktrees for which that cannot be told. Where another
// session started, its run answers for what was not changed there before it; what
// was is this run's. One whose folder is gone holds nothing.
func (g *Git) leftInLaterTrees(ctx context.Context, note *Note, others func(map[string]int64) map[string]*Note) (left, unsure int) {
	trees, err := g.otherTrees(ctx, note.Top)
	if err != nil {
		return 0, 1
	}
	later, made := map[string]otherTree{}, map[string]int64{}
	for _, tree := range trees {
		if !tree.since(note) {
			continue
		}
		folder, err := tree.folder()
		if err != nil {
			unsure++
			continue
		}
		if _, err := os.Stat(folder); errors.Is(err, fs.ErrNotExist) {
			continue
		}
		later[folder] = tree
		if second, ok := tree.made(); ok {
			made[folder] = second
		}
	}
	firsts := map[string]*Note{}
	if others != nil && len(made) > 0 {
		firsts = others(made)
	}
	for folder, tree := range later {
		files, err := tree.status(ctx, folder)
		if err != nil {
			unsure++
			continue
		}
		first := firsts[folder]
		unlisted := 0
		for _, file := range files {
			if first == nil {
				left++
			} else if _, listed := first.Entries[PathKey(file.path)]; listed {
				left++
			} else {
				unlisted++
			}
		}
		if unlisted > 0 && !first.Complete {
			unsure++
		}
	}
	return left, unsure
}

// readLogs reads them in one read-only call, as heldElsewhere reads the stash.
// ok=false is a list that may lack some: nothing can be told from it.
func (g *Git) readLogs(ctx context.Context, note *Note, head string) (*headLogs, bool) {
	trees, err := g.otherTrees(ctx, note.Top)
	if err != nil {
		return nil, false
	}
	var names []string
	for _, tree := range trees {
		if !tree.since(note) {
			names = append(names, tree.head)
		}
	}
	args := append([]string{"log", "--walk-reflogs", "--date=unix", "--format=%gd%x00%H%x00%P%x00%ct%x00%gs%x00%s", "--ignore-missing", "HEAD", "refs/stash"}, names...)
	output, _, err := g.call(ctx, gitLocalLimit, append(args, "--"), nil)
	if err != nil || len(output) >= sys.DefaultMaxOutput {
		return nil, false
	}
	logs := &headLogs{note: note, head: head}
	others := map[string][]logEntry{}
	for _, line := range strings.Split(output, "\n") {
		fields := strings.SplitN(line, "\x00", 6)
		at := strings.LastIndex(fields[0], "@{")
		if len(fields) != 6 || at < 0 || !strings.HasSuffix(fields[0], "}") {
			continue
		}
		when, err := strconv.ParseInt(fields[0][at+2:len(fields[0])-1], 10, 64)
		if err != nil {
			return nil, false
		}
		committed, err := strconv.ParseInt(fields[3], 10, 64)
		if err != nil {
			return nil, false
		}
		parent, _, _ := strings.Cut(fields[2], " ")
		entry := logEntry{when: when, committed: committed, hash: fields[1], parent: parent, subject: fields[4], message: fields[5]}
		switch ref := fields[0][:at]; ref {
		case "HEAD":
			logs.own = append(logs.own, entry)
		case "stash", "refs/stash":
			logs.stashes = append(logs.stashes, entry)
		default:
			others[ref] = append(others[ref], entry)
		}
	}
	for _, entries := range others {
		logs.others = append(logs.others, entries)
	}
	return logs, true
}

// elsewhere are the commits made in another worktree, and not in this one.
func (l *headLogs) elsewhere() map[string]bool {
	commits := map[string]bool{}
	for _, entries := range l.others {
		for _, entry := range entries {
			if entry.made() {
				commits[entry.hash] = true
			}
		}
	}
	for _, entry := range l.own {
		if entry.made() {
			delete(commits, entry.hash)
		}
	}
	return commits
}

// stashedElsewhere is whether another worktree made the stash entry: this
// worktree's HEAD was not on its commit, or not on its branch, at any time since
// the note, and the other one's reflog has the reset that came with it. This
// worktree's reflog has to go back to the note and up to its commit now.
func (l *headLogs) stashedElsewhere(stash logEntry) bool {
	whole := slices.ContainsFunc(l.own, func(e logEntry) bool { return e.when <= l.note.At/1000 }) && l.own[0].hash == l.head
	if !whole || l.couldStash(stash) {
		return false
	}
	for _, entries := range l.others {
		for _, entry := range entries {
			if after := entry.when - stash.committed; entry.subject == stashReset && entry.hash == stash.parent && after >= 0 && after <= stashResetWithin {
				return true
			}
		}
	}
	return false
}

// couldStash is whether this worktree could have made the stash entry since the
// note: it was on the entry's commit and on its branch. A message in other words
// names no branch, and then the commit decides.
func (l *headLogs) couldStash(stash logEntry) bool {
	named := stashBranch.FindStringSubmatch(stash.message)
	onCommit := stash.parent == l.note.Head
	onBranch := named == nil || isBranch(l.note.Branch, named[1])
	for _, entry := range l.own {
		if entry.when < l.note.At/1000 {
			continue
		}
		onCommit = onCommit || entry.hash == stash.parent
		// Every way to move HEAD to a branch names it in the entry: a checkout both
		// branches, a rename both names, a rebase the one it returns to.
		onBranch = onBranch || slices.ContainsFunc(strings.Fields(entry.subject), func(word string) bool { return isBranch(word, named[1]) })
	}
	return onCommit && onBranch
}

// isBranch is whether name is the branch a stash entry names. An older git
// names only what follows the last slash.
func isBranch(name, stashed string) bool {
	return name == stashed || strings.HasSuffix(name, "/"+stashed)
}

// stashesElsewhere are the stash entries another worktree made since the note.
func (l *headLogs) stashesElsewhere() map[string]bool {
	entries := map[string]bool{}
	for _, stash := range l.stashes {
		if !slices.Contains(l.note.Tips, stash.hash) && l.stashedElsewhere(stash) {
			entries[stash.hash] = true
		}
	}
	return entries
}

// ownSubjects begin the reflog entries of a commit made by `git commit`: the
// run's own. A pull, a checkout, a reset, a rebase, a cherry-pick or a merge
// git concluded by itself records other words.
var ownSubjects = []string{"commit: ", "commit (initial): ", "commit (amend): ", "commit (merge): "}

// ownCommits counts the commits the run made itself: the `git commit` entries
// this worktree's HEAD reflog records after the note's second. Another
// worktree's commits are not counted, a worktree the run made on the way
// included: nothing tells a commit made there from a person's, and a commit
// missed sends the issue to a person. ok=false is a count the host cannot vouch
// for: a stash entry the note did not hold and no other worktree made (the run
// put work aside), a note that did not keep every held commit, or no reflog of
// HEAD (core.logAllRefUpdates off).
func (l *headLogs) ownCommits() (int, bool) {
	if !l.note.TipsAll || len(l.own) == 0 {
		return 0, false
	}
	elsewhere := l.stashesElsewhere()
	for _, stash := range l.stashes {
		if !slices.Contains(l.note.Tips, stash.hash) && !elsewhere[stash.hash] {
			return 0, false
		}
	}
	own := 0
	for _, entry := range l.own {
		// After the note's second: an entry of that same second may be from
		// before it, and a commit missed sends the issue to a person.
		if entry.when*1000 > l.note.At && slices.ContainsFunc(ownSubjects, func(prefix string) bool { return strings.HasPrefix(entry.subject, prefix) }) {
			own++
		}
	}
	return own, true
}

// commitLine is how asideFiles has git name each commit before its files.
var commitLine = regexp.MustCompile(`^\x01([0-9a-f]{40,64})$`)

// filesOf are the files of a `log --format=%x01%H --name-only -z`, without those
// of the commits left out, and how many commits that leaves.
func filesOf(output string, leftOut map[string]bool) (map[string]bool, int) {
	files, commits := map[string]bool{}, 0
	counted, first := false, false
	for _, part := range strings.Split(output, "\x00") {
		if line := commitLine.FindStringSubmatch(part); line != nil {
			counted, first = !leftOut[line[1]], true
			if counted {
				commits++
			}
			continue
		}
		if first {
			// git puts a line break between a commit's line and its first file.
			part, first = strings.TrimPrefix(part, "\n"), false
		}
		if counted && part != "" {
			files[part] = true
		}
	}
	return files, commits
}
