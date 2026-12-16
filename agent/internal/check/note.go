package check

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// A run note: the state of a session's git folder when a workflow run first
// started its CLI there or first sent it a prompt, so a later check with
// scope "run" can tell what changed since.
//
// ⚠ FILE NAMES ARE OUTSIDE TEXT. A note keys each changed file by the sha256 of
// its path's bytes and never holds the name itself; nothing of a note is
// logged or sent. The folder and the branch names it holds stay in this file,
// in the agent's own state folder, readable only by the agent's account.
//
// ⚠ BOUNDED. A folder with more changed files than NoteLimits.Entries, or a file
// too large or too late to read, is noted without a content hash; a file a note
// does not cover with a hash can never count as "as it was at the start".

// NoteVersion is the note format this build writes and reads. 2 adds the local
// branch tips and puts each file's mode and index state in its hash.
const NoteVersion = 2

// Kinds of a changed file in a note.
const (
	kindFile   = "file"
	kindLink   = "link"
	kindAbsent = "absent"
	kindSub    = "sub"
	kindDir    = "dir"
	kindOther  = "other"
)

// NoteLimits bound one note, and the reading of the same files at check time.
type NoteLimits struct {
	// Entries is the most changed files a note lists.
	Entries int
	// FileBytes is the largest file whose content is hashed.
	FileBytes int64
	// TotalBytes is the most content hashed in all.
	TotalBytes int64
	// Time is the most a note may take.
	Time time.Duration
}

// DefaultNoteLimits are the bounds the agent uses.
var DefaultNoteLimits = NoteLimits{Entries: 2000, FileBytes: 32 << 20, TotalBytes: 256 << 20, Time: 5 * time.Second}

// noteTipsMax is the most commits a note keeps of what holds work: the local
// branches, the stash entries and the other worktrees' HEADs. Past it the note
// keeps none, and a commit off every remote held there cannot be told apart
// from one that was there before.
const noteTipsMax = 1000

// errTooMany is a list of held commits longer than a note keeps.
var errTooMany = errors.New("more held commits than a note keeps")

// NoteEntry is one file that differed from HEAD when the note was taken.
type NoteEntry struct {
	// Status is git's two-letter status, or "??" for an untracked file.
	Status string `json:"s"`
	Kind   string `json:"k"`
	// Hash is the sha256 of the content (a link's target), the mode and the
	// index state; empty when the note does not cover it: past the bounds, or a
	// submodule or a nested repository, whose inside the note does not read.
	Hash string `json:"h,omitempty"`
}

// Note is a folder's state at a run's first dispatch to its session.
type Note struct {
	V  int   `json:"v"`
	At int64 `json:"at"`
	// Backend and Session name the session the note was taken for: a check of
	// another session cannot use it.
	Backend    string `json:"backend"`
	Session    string `json:"session"`
	Repository bool   `json:"repository"`
	// Top is the repository's top folder, where the check runs.
	Top      string `json:"top,omitempty"`
	Head     string `json:"head,omitempty"`
	Branch   string `json:"branch,omitempty"`
	Upstream string `json:"upstream,omitempty"`
	// Complete is whether Entries lists every changed file.
	Complete bool `json:"complete"`
	// Tips are the commits the local branches, the stash entries and the other
	// worktrees' HEADs pointed at, and TipsAll whether they are all of them:
	// commits since, held by any of those, are the run's.
	Tips    []string `json:"tips,omitempty"`
	TipsAll bool     `json:"tipsAll"`
	// Entries are keyed by PathKey.
	Entries map[string]NoteEntry `json:"entries,omitempty"`
}

// PathKey is how a note names a file: the sha256 of its path's bytes.
func PathKey(path string) string {
	sum := sha256.Sum256([]byte(path))
	return hex.EncodeToString(sum[:])
}

// statusEntry is one file `status --porcelain=v2 -z` lists: its two-letter
// status, its submodule field, its mode in the worktree, and its index state
// (the index's modes and objects, every stage of an unmerged file).
type statusEntry struct {
	path, status, sub, mode, index string
}

// statusArgs lists what differs from HEAD, a rename as a delete and an add.
var statusArgs = []string{"status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames"}

// parseStatus reads `status --porcelain=v2 -z`. A path is whatever follows the
// fixed fields, spaces included.
func parseStatus(output string) []statusEntry {
	fields := strings.Split(output, "\x00")
	var entries []statusEntry
	for i := 0; i < len(fields); i++ {
		line := fields[i]
		if len(line) < 3 {
			continue
		}
		switch line[0] {
		case '1':
			// 1 XY sub mH mI mW hH hI path
			parts := strings.SplitN(line, " ", 9)
			if len(parts) == 9 {
				entries = append(entries, statusEntry{path: parts[8], status: parts[1], sub: parts[2], mode: parts[5], index: parts[4] + " " + parts[7]})
			}
		case '2':
			// Only when renames are detected; the source path is the next field.
			parts := strings.SplitN(line, " ", 10)
			if len(parts) == 10 {
				entries = append(entries, statusEntry{path: parts[9], status: parts[1], sub: parts[2], mode: parts[5], index: parts[4] + " " + parts[7]})
			}
			i++
		case 'u':
			// u XY sub m1 m2 m3 mW h1 h2 h3 path
			parts := strings.SplitN(line, " ", 11)
			if len(parts) == 11 {
				entries = append(entries, statusEntry{path: parts[10], status: parts[1], sub: parts[2], mode: parts[6], index: strings.Join([]string{parts[3], parts[4], parts[5], parts[7], parts[8], parts[9]}, " ")})
			}
		case '?':
			entries = append(entries, statusEntry{path: line[2:], status: "??", sub: "N..."})
		}
	}
	return entries
}

// hasher reads the content of changed files within a budget.
type hasher struct {
	root     *os.Root
	limits   NoteLimits
	used     int64
	deadline time.Time
}

func newHasher(top string, limits NoteLimits, deadline time.Time) (*hasher, error) {
	root, err := os.OpenRoot(top)
	if err != nil {
		return nil, err
	}
	return &hasher{root: root, limits: limits, deadline: deadline}, nil
}

func (h *hasher) close() { _ = h.root.Close() }

func digest(parts ...string) string {
	sum := sha256.New()
	for _, part := range parts {
		sum.Write([]byte(part))
		sum.Write([]byte{0})
	}
	return hex.EncodeToString(sum.Sum(nil))
}

// entry is the kind and hash of one changed file, read through the
// repository's root so a link cannot lead outside it. The hash covers the
// content, the mode and the index state, so a chmod or a staged change of a
// file that was already changed is a change. It is empty when the file is past
// the bounds or cannot be read, and for a submodule or a nested repository: what
// changes inside them the note cannot see, so they are never "as they were".
func (h *hasher) entry(changed statusEntry) (string, string) {
	if strings.HasPrefix(changed.sub, "S") {
		return kindSub, ""
	}
	name := strings.TrimSuffix(changed.path, "/")
	info, err := h.root.Lstat(name)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return kindAbsent, digest("absent", changed.index)
	case err != nil:
		return kindOther, ""
	}
	switch mode := info.Mode(); {
	case mode&fs.ModeSymlink != 0:
		target, err := h.root.Readlink(name)
		if err != nil {
			return kindLink, ""
		}
		return kindLink, digest("link", target, changed.index)
	case mode.IsDir():
		// An untracked repository inside this one: git lists it as one entry.
		return kindDir, ""
	case !mode.IsRegular():
		return kindOther, ""
	}
	if info.Size() > h.limits.FileBytes || h.used+info.Size() > h.limits.TotalBytes || time.Now().After(h.deadline) {
		return kindFile, ""
	}
	file, err := h.root.Open(name)
	if err != nil {
		return kindFile, ""
	}
	defer file.Close()
	sum := sha256.New()
	read, err := io.Copy(sum, io.LimitReader(file, h.limits.FileBytes+1))
	h.used += read
	if err != nil || read > h.limits.FileBytes {
		return kindFile, ""
	}
	// Git's mode for a tracked file; the executable bit for an untracked one.
	mode := changed.mode
	if mode == "" && info.Mode().Perm()&0o111 != 0 {
		mode = "x"
	}
	return kindFile, digest("file", hex.EncodeToString(sum.Sum(nil)), mode, changed.index)
}

// TakeNote notes the folder: the repository it is in, HEAD, the branch and its
// upstream, and every changed file's kind and content hash, within limits.
// ok=false is a folder git could not answer for at all: nothing to keep, and a
// check then says it cannot tell.
func TakeNote(ctx context.Context, folder string, limits NoteLimits, now time.Time) (Note, bool) {
	note := Note{V: NoteVersion, At: now.UnixMilli()}
	if !filepath.IsAbs(folder) {
		return note, false
	}
	ctx, cancel := context.WithTimeout(ctx, limits.Time)
	defer cancel()
	g := NewGit(folder)
	output, code, err := g.call(ctx, gitLocalLimit, []string{"rev-parse", "--show-toplevel"}, []int{0, 128})
	switch {
	case err != nil:
		return note, false
	case code != 0:
		// Not in a repository: what a check then answers too.
		return note, true
	case !filepath.IsAbs(strings.TrimSpace(output)):
		return note, false
	}
	note.Repository = true
	note.Top = strings.TrimSpace(output)
	g = NewGit(note.Top)
	note.Head = g.commit(ctx, "HEAD")
	note.Branch = g.branchName(ctx)
	note.Upstream = g.configuredUpstream(ctx)
	note.Tips, note.TipsAll = g.noteTips(ctx, note.Top)
	output, _, err = g.call(ctx, gitLocalLimit, statusArgs, nil)
	if err != nil {
		return note, true
	}
	changed := parseStatus(output)
	listedAll := len(output) < sys.DefaultMaxOutput
	deadline, _ := ctx.Deadline()
	h, err := newHasher(note.Top, limits, deadline)
	if err != nil {
		return note, true
	}
	defer h.close()
	note.Entries = map[string]NoteEntry{}
	for i, file := range changed {
		if i >= limits.Entries {
			return note, true
		}
		kind, hash := h.entry(file)
		note.Entries[PathKey(file.path)] = NoteEntry{Status: file.status, Kind: kind, Hash: hash}
	}
	note.Complete = listedAll
	return note, true
}

// Covered is how many of the note's files have a content hash.
func (n Note) Covered() int {
	covered := 0
	for _, entry := range n.Entries {
		if entry.Hash != "" {
			covered++
		}
	}
	return covered
}

// commit is the commit rev names, or "" when it names none.
func (g *Git) commit(ctx context.Context, rev string) string {
	output, code, err := g.call(ctx, gitLocalLimit, []string{"rev-parse", "--verify", "--quiet", rev + "^{commit}"}, []int{0, 1, 128})
	if err != nil || code != 0 {
		return ""
	}
	return strings.TrimSpace(output)
}

// branchName is the checked-out branch, or "" when HEAD is detached.
func (g *Git) branchName(ctx context.Context) string {
	output, code, err := g.call(ctx, gitLocalLimit, []string{"symbolic-ref", "--quiet", "--short", "HEAD"}, []int{0, 1, 128})
	if err != nil || code != 0 {
		return ""
	}
	return strings.TrimSpace(output)
}

// noteTips are the distinct commits the local branches, the stash entries and
// the other worktrees' HEADs point at, sorted, and whether that is all of them
// (false past noteTipsMax, or when git failed). top is this worktree's top.
func (g *Git) noteTips(ctx context.Context, top string) ([]string, bool) {
	output, _, err := g.call(ctx, gitLocalLimit, []string{"for-each-ref", "--format=%(objectname)", "refs/heads"}, nil)
	if err != nil || len(output) >= sys.DefaultMaxOutput {
		return nil, false
	}
	held, err := g.heldElsewhere(ctx, top)
	if err != nil {
		return nil, false
	}
	seen := map[string]bool{}
	for _, tip := range append(strings.Fields(output), held...) {
		seen[tip] = true
	}
	if len(seen) > noteTipsMax {
		return nil, false
	}
	tips := make([]string, 0, len(seen))
	for tip := range seen {
		tips = append(tips, tip)
	}
	sort.Strings(tips)
	return tips, true
}

// heldElsewhere are the commits that hold work outside the local branches: the
// stash entries, and the HEADs of the repository's other worktrees (a detached
// one holds commits no branch has). top is this worktree's top folder.
//
// ⚠ NOT `git stash list` OR `git worktree list`. Both commands can also write,
// and the runner runs only read-only ones: the stash list is the reflog of
// refs/stash, and each worktree's HEAD is git's own name for it, resolved by
// rev-list (so a reftable repository answers as a files one does).
func (g *Git) heldElsewhere(ctx context.Context, top string) ([]string, error) {
	output, _, err := g.call(ctx, gitLocalLimit, []string{"log", "--walk-reflogs", "--format=%H", "--ignore-missing", "refs/stash", "--"}, nil)
	if err != nil {
		return nil, err
	}
	if len(output) >= sys.DefaultMaxOutput {
		return nil, errTooMany
	}
	held := strings.Fields(output)
	names, err := g.otherHeads(ctx, top)
	if err != nil {
		return nil, err
	}
	if len(held)+len(names) > noteTipsMax {
		return nil, errTooMany
	}
	if len(names) == 0 {
		return held, nil
	}
	output, _, err = g.call(ctx, gitLocalLimit, append([]string{"rev-list", "--no-walk", "--ignore-missing"}, names...), nil)
	if err != nil {
		return nil, err
	}
	if len(output) >= sys.DefaultMaxOutput {
		return nil, errTooMany
	}
	return append(held, strings.Fields(output)...), nil
}

// otherHeads are git's names for the HEADs of the repository's other worktrees
// (main-worktree/HEAD, worktrees/<name>/HEAD). top is this worktree's top.
func (g *Git) otherHeads(ctx context.Context, top string) ([]string, error) {
	output, _, err := g.call(ctx, gitLocalLimit, []string{"rev-parse", "--git-common-dir", "--git-dir"}, nil)
	if err != nil {
		return nil, err
	}
	dirs := strings.Split(strings.TrimSuffix(output, "\n"), "\n")
	if len(dirs) != 2 {
		return nil, errors.New("git dirs not listed")
	}
	for i, dir := range dirs {
		if !filepath.IsAbs(dir) {
			dir = filepath.Join(top, dir)
		}
		dirs[i] = filepath.Clean(dir)
	}
	common, own := dirs[0], dirs[1]
	var names []string
	if own != common {
		names = append(names, "main-worktree/HEAD")
	}
	entries, err := os.ReadDir(filepath.Join(common, "worktrees"))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	for _, entry := range entries {
		if entry.IsDir() && filepath.Join(common, "worktrees", entry.Name()) != own {
			names = append(names, "worktrees/"+entry.Name()+"/HEAD")
		}
	}
	if len(names) > noteTipsMax {
		return nil, errTooMany
	}
	return names, nil
}

// configuredUpstream is the full name of the checked-out branch's upstream,
// or "" when it has none.
func (g *Git) configuredUpstream(ctx context.Context) string {
	output, code, err := g.call(ctx, gitLocalLimit, []string{"rev-parse", "--symbolic-full-name", "@{upstream}"}, []int{0, 128})
	if err != nil || code != 0 || !strings.HasPrefix(strings.TrimSpace(output), "refs/") {
		return ""
	}
	return strings.TrimSpace(output)
}

// ---------------------------------------------------------------- store

// noteFileMax bounds what a reader takes: a note at its limits is about
// 2,000 entries of some 150 bytes.
const noteFileMax = 4 << 20

// noteMaxCount and noteMaxAge bound the notes kept.
const noteMaxCount = 256

// NoteMaxAge is how long a note is kept: as long as a tool record.
var NoteMaxAge = time.Duration(protocol.SessionCheckLimitsHours) * time.Hour

var noteID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// ErrNoteUnreadable says a note is missing, damaged, or not this build's.
var ErrNoteUnreadable = errors.New("run note unreadable")

// NoteStore keeps run notes in Dir, one file per dispatch id, readable only
// by the agent's account.
type NoteStore struct {
	Dir string
}

func (s NoteStore) path(id string) (string, error) {
	id = strings.ToLower(id)
	if s.Dir == "" || !noteID.MatchString(id) {
		return "", ErrNoteUnreadable
	}
	return filepath.Join(s.Dir, id+".json"), nil
}

// private is whether the folder is a directory only its owner can open.
func (s NoteStore) private() bool {
	info, err := os.Lstat(s.Dir)
	return err == nil && info.IsDir() && info.Mode().Perm()&0o077 == 0
}

// Write keeps the note of dispatch id, replacing the file whole, and prunes.
func (s NoteStore) Write(id string, note Note, now time.Time) error {
	file, err := s.path(id)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return err
	}
	if !s.private() {
		return ErrNoteUnreadable
	}
	encoded, err := json.Marshal(note)
	if err != nil {
		return err
	}
	temporary, err := os.CreateTemp(s.Dir, ".note-*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if _, err := temporary.Write(encoded); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	if err := os.Rename(temporary.Name(), file); err != nil {
		return err
	}
	s.Prune(now)
	return nil
}

// Read is the note of dispatch id. Anything but a note this build wrote, in a
// folder only the agent can open, no older than NoteMaxAge, is
// ErrNoteUnreadable: an older one is "cannot tell" even before it is pruned.
func (s NoteStore) Read(id string) (*Note, error) {
	file, err := s.path(id)
	if err != nil || !s.private() {
		return nil, ErrNoteUnreadable
	}
	handle, err := os.Open(file)
	if err != nil {
		return nil, ErrNoteUnreadable
	}
	defer handle.Close()
	info, err := handle.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > noteFileMax || time.Since(info.ModTime()) > NoteMaxAge {
		return nil, ErrNoteUnreadable
	}
	var note Note
	if err := json.NewDecoder(io.LimitReader(handle, noteFileMax)).Decode(&note); err != nil || note.V != NoteVersion {
		return nil, ErrNoteUnreadable
	}
	return &note, nil
}

// Prune drops notes older than NoteMaxAge, and the oldest past noteMaxCount.
func (s NoteStore) Prune(now time.Time) {
	if s.Dir == "" || !s.private() {
		return
	}
	entries, err := os.ReadDir(s.Dir)
	if err != nil {
		return
	}
	type kept struct {
		name string
		at   time.Time
	}
	var notes []kept
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil || !strings.HasSuffix(entry.Name(), ".json") && !strings.HasPrefix(entry.Name(), ".note-") {
			continue
		}
		if now.Sub(info.ModTime()) > NoteMaxAge {
			_ = os.Remove(filepath.Join(s.Dir, entry.Name()))
			continue
		}
		if strings.HasSuffix(entry.Name(), ".json") {
			notes = append(notes, kept{entry.Name(), info.ModTime()})
		}
	}
	if len(notes) <= noteMaxCount {
		return
	}
	sort.Slice(notes, func(i, j int) bool { return notes[i].at.After(notes[j].at) })
	for _, note := range notes[noteMaxCount:] {
		_ = os.Remove(filepath.Join(s.Dir, note.name))
	}
}

// ---------------------------------------------------------------- the check

// Reasons of a scope "run" rule.
const (
	ReasonRunClean        = "run-clean"
	ReasonRunUncommitted  = "run-uncommitted"
	ReasonRunUnpushed     = "run-unpushed"
	ReasonRunNoUpstream   = "run-no-upstream"
	ReasonRunStartUnknown = "run-start-unknown"
	ReasonRunStartPartial = "run-start-partial"
)

// ScopeRun is the clean rule's scope that looks only at what a run changed.
const ScopeRun = "run"

// RunNote is a check's note: the one its startNote names, and why there is
// none (Err).
type RunNote struct {
	Note *Note
	Err  error
	// Backend and Session are the checked session's, compared with the note's.
	Backend, Session string
}

// paths are the NUL-separated paths of a git call, and whether the output
// reached the runner's cap (sys.DefaultMaxOutput) and may lack some.
func paths(output string) (map[string]bool, bool) {
	set := map[string]bool{}
	for _, path := range strings.Split(output, "\x00") {
		if path != "" {
			set[path] = true
		}
	}
	return set, len(output) >= sys.DefaultMaxOutput
}

// runChanges answers a clean rule with scope "run": every file that changed
// since the note passes when it is as it was then, or when its change is
// committed and that commit is on the upstream branch.
func runChanges(ctx context.Context, rule protocol.SessionCheckRule, run RunNote) protocol.SessionCheckVerdict {
	unknown := Verdict(rule.ID, false, ReasonRunStartUnknown, nil)
	note := run.Note
	if note == nil || run.Err != nil || note.Backend != run.Backend || !strings.EqualFold(note.Session, run.Session) {
		return unknown
	}
	if !note.Repository {
		return Verdict(rule.ID, false, ReasonNotARepository, nil)
	}
	g := NewGit(note.Top)
	output, code, err := g.call(ctx, gitLocalLimit, []string{"rev-parse", "--show-toplevel"}, []int{0, 128})
	switch {
	case err != nil:
		return Verdict(rule.ID, false, failure(ctx, err), nil)
	case code != 0 || strings.TrimSpace(output) != note.Top:
		return unknown
	}
	if note.Head != "" && g.commit(ctx, note.Head) == "" {
		return unknown
	}

	// Files that differ from HEAD now.
	output, _, err = g.call(ctx, gitLocalLimit, statusArgs, nil)
	if err != nil {
		return Verdict(rule.ID, false, failure(ctx, err), nil)
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(DefaultNoteLimits.Time)
	}
	h, err := newHasher(note.Top, DefaultNoteLimits, deadline)
	if err != nil {
		return unknown
	}
	defer h.close()
	uncommitted, undecided := 0, 0
	if len(output) >= sys.DefaultMaxOutput {
		// More changed files than git's output can list: some are unseen.
		undecided++
	}
	for _, file := range parseStatus(output) {
		if expired(ctx) {
			return Verdict(rule.ID, false, ReasonTimeLimit, nil)
		}
		then, listed := note.Entries[PathKey(file.path)]
		switch {
		case listed && then.Hash != "":
			kind, hash := h.entry(file)
			switch {
			case hash == "":
				undecided++
			case kind != then.Kind || hash != then.Hash:
				uncommitted++
			}
		case listed, !note.Complete:
			undecided++
		default:
			uncommitted++
		}
	}

	// Files whose committed content changed since the note.
	head := g.commit(ctx, "HEAD")
	var changed map[string]bool
	cut := false
	switch {
	case head == "" || head == note.Head:
	case note.Head == "":
		output, _, err = g.call(ctx, gitLocalLimit, []string{"ls-tree", "-r", "--name-only", "-z", "HEAD"}, nil)
		if err != nil {
			return Verdict(rule.ID, false, failure(ctx, err), nil)
		}
		changed, cut = paths(output)
	default:
		output, _, err = g.call(ctx, gitLocalLimit, []string{"diff", "--name-only", "-z", "--no-renames", note.Head, head}, nil)
		if err != nil {
			return Verdict(rule.ID, false, failure(ctx, err), nil)
		}
		changed, cut = paths(output)
	}
	unpushed, noUpstream := 0, 0
	if len(changed) > 0 {
		upstream := g.runUpstream(ctx, note)
		switch {
		case upstream == "":
			noUpstream = len(changed)
		default:
			output, _, err = g.call(ctx, gitLocalLimit, []string{"rev-list", "--count", head, "--not", upstream}, nil)
			if err != nil {
				return Verdict(rule.ID, false, failure(ctx, err), nil)
			}
			if strings.TrimSpace(output) == "0" {
				break
			}
			// --cc: a merge commit lists the files it changed against every
			// parent, so an edit made in the merge itself is seen.
			output, _, err = g.call(ctx, gitLocalLimit, []string{"log", "--format=", "--cc", "--name-only", "-z", "--no-renames", head, "--not", upstream}, nil)
			if err != nil {
				return Verdict(rule.ID, false, failure(ctx, err), nil)
			}
			touched, touchedCut := paths(output)
			for path := range changed {
				if touched[path] {
					unpushed++
				}
			}
			// Commits off the upstream whose files could not all be listed: what
			// is known is that work is not pushed.
			if unpushed == 0 && (cut || touchedCut) {
				unpushed = 1
			}
		}
	}

	// Commits made since the note that no remote has, held by any local branch,
	// HEAD, a stash entry or another worktree's HEAD: a commit left on a branch
	// HEAD moved away from is not pushed either, nor is work left in a stash.
	if unpushed == 0 && noUpstream == 0 {
		aside, err := g.asideFiles(ctx, note, head)
		switch {
		case errors.Is(err, errTooMany):
			// More stash entries and worktrees than a note keeps: which of them hold
			// the run's work cannot be told, which is not a failure of git.
			undecided++
		case err != nil:
			return Verdict(rule.ID, false, failure(ctx, err), nil)
		case aside > 0 && !note.TipsAll:
			// The note does not know which of them were there before.
			undecided++
		case aside > 0:
			unpushed = aside
		}
	}
	// The run's own commits ride on the verdicts that can close an issue, and
	// only when nothing of the run is undecided: a commit beside a file that
	// could not be decided says nothing about what is left uncommitted.
	withOwn := func(verdict protocol.SessionCheckVerdict) protocol.SessionCheckVerdict {
		if undecided > 0 || expired(ctx) {
			return verdict
		}
		if own, ok := g.ownCommits(ctx, note); ok {
			verdict.Own = counted(own)
		}
		return verdict
	}
	switch {
	case uncommitted > 0:
		return Verdict(rule.ID, false, ReasonRunUncommitted, counted(uncommitted))
	case unpushed > 0:
		return withOwn(Verdict(rule.ID, false, ReasonRunUnpushed, counted(unpushed)))
	case noUpstream > 0:
		return withOwn(Verdict(rule.ID, false, ReasonRunNoUpstream, counted(noUpstream)))
	case undecided > 0:
		return Verdict(rule.ID, false, ReasonRunStartPartial, counted(undecided))
	}
	return withOwn(Verdict(rule.ID, true, ReasonRunClean, counted(len(changed))))
}

// ownSubjects begin the reflog entries of a commit made by `git commit`: the
// run's own. A pull, a checkout, a reset, a rebase, a cherry-pick or a merge
// git concluded by itself records other words.
var ownSubjects = []string{"commit: ", "commit (initial): ", "commit (amend): ", "commit (merge): "}

// ownEntryWidth is how much of an entry's subject is read: the longest of
// ownSubjects, and a little more. git cuts the rest, so a line stays short.
const ownEntryWidth = 24

// ownCommits counts the commits the run made itself: the `git commit` entries
// this worktree's HEAD reflog records after the note's second. Another
// worktree's commits are not counted, a worktree the run made on the way
// included: nothing tells a commit made there from a person's, and a commit
// missed sends the issue to a person. ok=false is a count the host cannot vouch
// for: a stash entry the note did not hold (the run put work aside), a note
// that did not keep every held commit, no reflog of HEAD
// (core.logAllRefUpdates off), or more entries than one call reads.
//
// ⚠ ONE READ-ONLY CALL, as heldElsewhere reads the stash: `log --walk-reflogs`
// over HEAD and refs/stash, each subject cut by git. Nothing of an entry is
// kept but its time, its commit and whether it is a commit's.
func (g *Git) ownCommits(ctx context.Context, note *Note) (int, bool) {
	if !note.TipsAll {
		return 0, false
	}
	args := []string{"log", "--walk-reflogs", "--date=unix", "--format=%gd%x00%H%x00%<(" + strconv.Itoa(ownEntryWidth) + ",trunc)%gs", "--ignore-missing", "HEAD", "refs/stash", "--"}
	output, _, err := g.call(ctx, gitLocalLimit, args, nil)
	if err != nil || len(output) >= sys.DefaultMaxOutput {
		return 0, false
	}
	noted := make(map[string]bool, len(note.Tips))
	for _, tip := range note.Tips {
		noted[tip] = true
	}
	own, logged := 0, false
	for _, line := range strings.Split(output, "\n") {
		fields := strings.SplitN(line, "\x00", 3)
		at := strings.LastIndex(fields[0], "@{")
		if len(fields) != 3 || at < 0 || !strings.HasSuffix(fields[0], "}") {
			continue
		}
		ref := fields[0][:at]
		when, err := strconv.ParseInt(fields[0][at+2:len(fields[0])-1], 10, 64)
		if err != nil {
			return 0, false
		}
		if ref == "stash" || ref == "refs/stash" {
			if !noted[fields[1]] {
				return 0, false
			}
			continue
		}
		logged = logged || ref == "HEAD"
		// After the note's second: an entry of that same second may be from
		// before it, and a commit missed sends the issue to a person.
		if when*1000 > note.At && ownEntry(fields[2]) {
			own++
		}
	}
	if !logged {
		return 0, false
	}
	return own, true
}

// ownEntry is whether a reflog subject is a `git commit`'s.
func ownEntry(subject string) bool {
	for _, prefix := range ownSubjects {
		if strings.HasPrefix(subject, prefix) {
			return true
		}
	}
	return false
}

// asideFiles counts the files of the commits made since the note that no remote
// has: reachable from a local branch, HEAD, a stash entry or another worktree's
// HEAD, and not from any remote-tracking branch, the note's HEAD or a commit it
// noted. A commit that lists no file still counts as one. 0 is none.
func (g *Git) asideFiles(ctx context.Context, note *Note, head string) (int, error) {
	held, err := g.heldElsewhere(ctx, note.Top)
	if err != nil {
		return 0, err
	}
	since := []string{"--branches"}
	if head != "" {
		since = append(since, head)
	}
	since = append(since, held...)
	since = append(since, "--not", "--remotes")
	if note.Head != "" {
		since = append(since, note.Head)
	}
	since = append(since, note.Tips...)
	output, _, err := g.call(ctx, gitLocalLimit, append([]string{"rev-list", "--count", "--ignore-missing"}, since...), nil)
	if err != nil {
		return 0, err
	}
	if strings.TrimSpace(output) == "0" {
		return 0, nil
	}
	output, _, err = g.call(ctx, gitLocalLimit, append([]string{"log", "--format=", "--cc", "--name-only", "-z", "--no-renames", "--ignore-missing"}, since...), nil)
	if err != nil {
		return 0, err
	}
	files, _ := paths(output)
	return max(1, len(files)), nil
}

// runUpstream is the branch the run's commits must be on: the checked-out
// branch's upstream; else the one remote branch of the same name (a push
// without -u); else, on a detached HEAD, the upstream the note had.
func (g *Git) runUpstream(ctx context.Context, note *Note) string {
	if upstream := g.configuredUpstream(ctx); upstream != "" && g.commit(ctx, upstream) != "" {
		return upstream
	}
	branch := g.branchName(ctx)
	if branch == "" {
		if note.Upstream != "" && g.commit(ctx, note.Upstream) != "" {
			return note.Upstream
		}
		return ""
	}
	output, _, err := g.call(ctx, gitLocalLimit, []string{"for-each-ref", "--format=%(refname)", "refs/remotes/*/" + branch}, nil)
	if err != nil {
		return ""
	}
	refs := strings.Fields(output)
	if len(refs) == 1 {
		return refs[0]
	}
	return ""
}
