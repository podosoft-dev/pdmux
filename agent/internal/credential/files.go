package credential

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

const (
	pathMax = 255
	// ledgerMax is far more than the entries of a host take.
	ledgerMax = 1 << 20
	// contentMax is the most of a delivered file that is read back to hide it: the longest
	// value the contract lets through, in the longest UTF-8.
	contentMax = 4 * 16384
)

// errRefusedPath is a path that is not a place for a credential.
var errRefusedPath = errors.New("not a place for a credential")

// mark tells whether a file is still as this agent wrote it. ⚠ NEVER A HASH OF THE VALUE: a
// short value could be guessed from it.
type mark struct {
	Size    int64 `json:"size"`
	ModTime int64 `json:"modTime"`
}

func markOf(info os.FileInfo) mark {
	return mark{Size: info.Size(), ModTime: info.ModTime().UnixNano()}
}

// place is where a file is: Path below the home folder, with slashes, or without one Name in
// the agent's own folder for them.
type place struct {
	Path string `json:"path,omitempty"`
	Name string `json:"name,omitempty"`
}

func placeOf(item protocol.AgentCredential) place {
	switch {
	case item.Path != nil:
		return place{Path: *item.Path}
	case item.Name != nil:
		return place{Name: *item.Name}
	}
	return place{}
}

// refused says with a code why this is no place for a credential.
func (p place) refused() string {
	switch {
	case p == place{}:
		return CodeInvalid
	case p.Path != "" && !pathAllowed(p.Path):
		return CodePathRefused
	case p.Path == "" && !fileName.MatchString(p.Name):
		return CodeNameRefused
	}
	return ""
}

func (p place) same(other place) bool {
	return samePath(p.Path, other.Path) && samePath(p.Name, other.Name)
}

// fileName is a plain name. None begins with a dot: those beside the files are the agent's.
var fileName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$`)

// entry is one file this agent wrote.
type entry struct {
	ID string `json:"id"`
	place
	// Revision is empty until the file is there.
	Revision string `json:"revision,omitempty"`
	mark
	// Next is a write that has begun.
	Next *writing `json:"next,omitempty"`
}

type writing struct {
	ID       string `json:"id"`
	Revision string `json:"revision"`
	// Temp is the name of the file beside the target that will take its place.
	Temp string `json:"temp"`
	mark
}

// ledger is what this agent wrote for one host. ⚠ WRITTEN DOWN BEFORE THE FILE IS: an agent
// that dies in between finds what it left.
type ledger struct {
	Version int `json:"version"`
	// Agent tells whose list this is before the server says which host this is (Options.Identity).
	Agent string   `json:"agent,omitempty"`
	Files []*entry `json:"files"`
	// Gone are the last files that were taken away, the oldest first. ⚠ NOTHING CONFIRMS AN
	// ANSWER, so each one names all of these again: the server may never have read the last.
	Gone []protocol.AgentCredentialHeld `json:"gone,omitempty"`
}

// ended notes that a credential has no file any more, and back that it has one again.
func (l *ledger) ended(id, revision string) {
	l.back(id)
	if revision == "" || slices.ContainsFunc(l.Files, func(one *entry) bool { return one.ID == id }) {
		return // it never had one, or has it in another place
	}
	l.Gone = append(l.Gone, protocol.AgentCredentialHeld{ID: id, Revision: revision})
	l.Gone = l.Gone[max(0, len(l.Gone)-goneMax):]
}

func (l *ledger) back(id string) {
	l.Gone = slices.DeleteFunc(l.Gone, func(one protocol.AgentCredentialHeld) bool { return one.ID == id })
}

// goneMax is how many of them are kept: what an answer has room for beside a full list. The
// server counts those it still waits for as a host's, of which there are no more than these.
const goneMax = 16

// damaged is what a list that could not be read is moved to.
const damaged = ".damaged"

// files keeps the credentials that are files. Its methods are called with Keeper.filesMu held.
type files struct {
	dir    string // of the files without a path; "": this host takes no files
	home   string
	agent  string
	own    []string // the agent's own files and folders
	logger *log.Logger
	guard  func(paths []string)

	host   string
	ledger ledger
	// others are the files of other hosts' ledgers: an earlier install's, or another agent's.
	others []string
}

// lists is the folder of the ledgers. No file of a credential has such a name (fileName).
func (f *files) lists() string { return filepath.Join(f.dir, ".hosts") }

func (f *files) path(host string) string { return filepath.Join(f.lists(), host+".json") }

// begin has the files of every host protected before this agent knows which one it is, and
// says what it holds: known is false where that is not certain.
//
// ⚠ ONLY FROM A LIST THAT THIS VERY REGISTRATION WROTE. One of an earlier host on this machine
// names credentials that the server does not know.
func (f *files) begin() (held []protocol.AgentCredentialHeld, known bool) {
	if f.dir == "" {
		return nil, true
	}
	lists, unread := f.read()
	mine := ""
	for host, one := range lists {
		f.others = append(f.others, f.all(one)...)
		if f.agent != "" && one.Agent == f.agent {
			mine, held = host, one.held()
		}
	}
	f.protect()
	if mine == "" {
		return nil, len(lists) == 0 && !unread
	}
	return held, !f.lost(mine)
}

// lost says whether a list of this host could not be read once. What it named may still be
// there, so from then on nobody can say what the host holds, until a person removes it.
func (f *files) lost(host string) bool {
	_, err := os.Lstat(f.path(host) + damaged)
	return !errors.Is(err, os.ErrNotExist)
}

func (l ledger) held() []protocol.AgentCredentialHeld {
	held := []protocol.AgentCredentialHeld{}
	for _, one := range l.Files {
		if one.Revision != "" {
			held = append(held, protocol.AgentCredentialHeld{ID: one.ID, Revision: one.Revision})
		}
	}
	return held
}

func (f *files) all(one ledger) (paths []string) {
	for _, file := range one.Files {
		paths = append(paths, f.absolute(file)...)
	}
	return paths
}

// read is every ledger there is, by host, and whether one could not be read.
func (f *files) read() (lists map[string]ledger, unread bool) {
	lists = map[string]ledger{}
	found, err := os.ReadDir(f.lists())
	unread = err != nil && !errors.Is(err, os.ErrNotExist)
	for _, file := range found {
		host, isList := strings.CutSuffix(file.Name(), ".json")
		if !isList {
			unread = unread || strings.HasSuffix(file.Name(), damaged)
			continue
		}
		one, err := readLedger(f.path(host))
		if err != nil {
			unread = true
			continue
		}
		lists[host] = one
	}
	return lists, unread
}

// open reads what was written for a host, and ends what a write that was cut off left.
func (f *files) open(host string) {
	if f.dir == "" || f.host == host {
		return
	}
	lists, _ := f.read()
	own, found := lists[host]
	f.host, f.ledger, f.others = host, own, nil
	delete(lists, host)
	for _, one := range lists {
		f.others = append(f.others, f.all(one)...)
	}
	if _, err := os.Lstat(f.path(host)); err == nil && !found {
		// What it named is not known any more. The files stay, as a person's do.
		f.logger.Warn("Could not read which credential files were written; starting a new list")
		_ = os.Rename(f.path(host), f.path(host)+damaged)
	}
	f.recover()
	f.protect()
	if found && own.Agent != f.agent || !found && len(lists) > 0 {
		// So that the next agent knows its own list from the others at once.
		if err := f.save(); err != nil {
			f.failed("note", err)
		}
	}
}

func readLedger(path string) (ledger, error) {
	file, err := os.Open(path)
	if err != nil {
		return ledger{}, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() > ledgerMax {
		return ledger{}, errors.New("not a list of files")
	}
	var read ledger
	if err := json.NewDecoder(file).Decode(&read); err != nil {
		return ledger{}, errors.New("not a list of files")
	}
	for _, one := range read.Files {
		if one == nil || one.ID == "" || one.place.refused() != "" || one.Next != nil && !tempShape.MatchString(one.Next.Temp) {
			return ledger{}, errors.New("it names something that is not a credential's file")
		}
	}
	return read, nil
}

// save writes the ledger, on the disk when it returns, and has its files protected.
func (f *files) save() error {
	f.protect()
	f.ledger.Version, f.ledger.Agent = 1, f.agent
	text, err := json.Marshal(f.ledger)
	if err != nil {
		return err
	}
	if err := state.EnsureDir(f.lists()); err != nil {
		return err
	}
	path := f.path(f.host)
	file, err := os.OpenFile(path+".tmp", os.O_WRONLY|os.O_CREATE|os.O_TRUNC, state.FileMode)
	if err != nil {
		return err
	}
	_, err = file.Write(text)
	err = errors.Join(err, file.Sync(), file.Close())
	if err == nil {
		err = os.Rename(path+".tmp", path)
	}
	if err != nil {
		_ = os.Remove(path + ".tmp")
	}
	return err
}

// protect tells the file readers what not to hand out.
func (f *files) protect() {
	paths := slices.Clone(f.others)
	for _, one := range f.ledger.Files {
		paths = append(paths, f.absolute(one)...)
	}
	f.guard(paths)
}

// absolute is a file of the ledger and, while it is written, the file beside it.
func (f *files) absolute(one *entry) []string {
	path := filepath.Join(f.home, filepath.FromSlash(one.Path))
	if one.Path == "" {
		path = filepath.Join(f.dir, one.Name)
	}
	if one.Next == nil {
		return []string{path}
	}
	return []string{path, filepath.Join(filepath.Dir(path), one.Next.Temp)}
}

// recover ends the writes that were cut off: one whose file is in place counts, of any other
// the file beside it goes.
func (f *files) recover() {
	changed := false
	for _, one := range slices.Clone(f.ledger.Files) {
		if one.Next == nil {
			continue
		}
		temp := one.Next.Temp
		dir, name, err := f.folder(one.place, false)
		if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, errRefusedPath) {
			continue // looked at again before the next write
		}
		if err == nil {
			info, statErr := dir.Lstat(name)
			if statErr == nil && info.Mode().IsRegular() && one.Next.ModTime != 0 && markOf(info) == one.Next.mark {
				f.placed(one)
			}
			if err := dir.Remove(temp); err != nil && !errors.Is(err, os.ErrNotExist) {
				dir.Close()
				continue
			}
			dir.Close()
		}
		f.settled(one)
		changed = true
	}
	if changed {
		if err := f.save(); err != nil {
			f.logger.Warn("Could not write down which credential files there are", log.F("error", err.Error()))
		}
	}
}

// placed makes the write that began what the entry is.
func (f *files) placed(one *entry) {
	id, revision := one.ID, one.Revision
	one.ID, one.Revision, one.mark, one.Next = one.Next.ID, one.Next.Revision, one.Next.mark, nil
	f.ledger.ended(id, revision) // its file may be another credential's now
	f.ledger.back(one.ID)
}

// close ends the list of a host that is no more; it stays while it names a file.
func (f *files) close(host string) {
	if f.host == "" || f.host != host {
		return
	}
	f.ledger.Gone = nil
	if len(f.ledger.Files) > 0 {
		if err := f.save(); err != nil {
			f.failed("note", err)
		}
		return
	}
	_ = os.Remove(f.path(host))
}

// settled ends the write of an entry; one that never had a file is dropped.
func (f *files) settled(one *entry) {
	one.Next = nil
	if one.Revision == "" {
		f.drop(one)
	}
}

func (f *files) drop(one *entry) {
	f.ledger.Files = slices.DeleteFunc(f.ledger.Files, func(other *entry) bool { return other == one })
}

func (f *files) at(where place) *entry {
	for _, one := range f.ledger.Files {
		if one.same(where) {
			return one
		}
	}
	return nil
}

// put makes the file what the item says, and answers with a code where it does not.
func (f *files) put(item protocol.AgentCredential) string {
	if f.host == "" {
		return CodeWriteFailed
	}
	dir, name, err := f.folder(placeOf(item), true)
	if errors.Is(err, errRefusedPath) {
		return CodePathRefused
	}
	if err != nil {
		return f.failed("folder", err)
	}
	defer dir.Close()
	one := f.at(placeOf(item))
	before, err := dir.Lstat(name)
	replace := item.Replace != nil && *item.Replace
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return f.failed("look", err)
	case !before.Mode().IsRegular():
		return CodePathRefused
	case one == nil && !replace:
		return CodeFileExists
	case one == nil:
	case one.ID == item.ID && one.Revision == item.Revision:
		// It was given. What a person has made of it since is theirs.
		return ""
	case markOf(before) != one.mark && !replace:
		return CodeFileChanged
	}
	if err := f.write(dir, name, before, one, item); err != nil {
		return f.failed("write", err)
	}
	return ""
}

// failed logs why, without the path: it can be a name nobody else is to know.
func (f *files) failed(step string, err error) string {
	var at *os.PathError
	if errors.As(err, &at) {
		err = at.Err
	}
	var between *os.LinkError
	if errors.As(err, &between) {
		err = between.Err
	}
	f.logger.Warn("Could not write a credential's file", log.F("step", step), log.F("error", err.Error()))
	return CodeWriteFailed
}

// errFileMoved is a file that somebody wrote while its new content was being prepared.
var errFileMoved = errors.New("the file was changed meanwhile")

// write puts the value into a file beside the target and has it take the target's place, so
// a reader sees the old text or the new and never a part.
func (f *files) write(dir *os.Root, name string, before os.FileInfo, one *entry, item protocol.AgentCredential) (err error) {
	fresh := one == nil
	if fresh {
		one = &entry{ID: item.ID, place: placeOf(item)}
		f.ledger.Files = append(f.ledger.Files, one)
	}
	one.Next = &writing{ID: item.ID, Revision: item.Revision, Temp: tempName()}
	placed := false
	defer func() {
		if placed {
			return
		}
		if gone := dir.Remove(one.Next.Temp); gone != nil && !errors.Is(gone, os.ErrNotExist) {
			return // still written down, so it is tried again
		}
		f.settled(one)
		err = errors.Join(err, f.save())
	}()
	if err := f.save(); err != nil {
		return err
	}
	info, err := writeNew(dir, one.Next.Temp, *item.Value)
	if err != nil {
		return err
	}
	one.Next.mark = markOf(info)
	if err := f.save(); err != nil {
		return err
	}
	now, err := dir.Lstat(name)
	if (err == nil) != (before != nil) || err == nil && (!os.SameFile(now, before) || markOf(now) != markOf(before)) {
		return errFileMoved
	}
	if err := dir.Rename(one.Next.Temp, name); err != nil {
		return err
	}
	placed = true
	f.placed(one)
	// The file is there whatever comes of this; the ledger on the disk says how to find out.
	if err := f.save(); err != nil {
		f.failed("note", err)
	}
	return nil
}

func writeNew(dir *os.Root, name, value string) (os.FileInfo, error) {
	file, err := dir.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, state.FileMode)
	if err != nil {
		return nil, err
	}
	_, err = file.WriteString(value)
	info, statErr := file.Stat()
	return info, errors.Join(err, file.Sync(), statErr, file.Close())
}

// take removes a file, and says with a code why it did not. ⚠ ONLY ONE THAT IS AS THIS AGENT
// WROTE IT: a program may have signed in again and written its own token there.
func (f *files) take(one *entry) string {
	dir, name, err := f.folder(one.place, false)
	if errors.Is(err, errRefusedPath) {
		return CodeFileChanged
	}
	if err == nil {
		defer dir.Close()
		var info os.FileInfo
		if info, err = dir.Lstat(name); err == nil {
			if !info.Mode().IsRegular() || markOf(info) != one.mark {
				return CodeFileChanged
			}
			err = dir.Remove(name)
		}
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return f.failed("remove", err)
	}
	f.drop(one)
	f.ledger.ended(one.ID, one.Revision)
	if err := f.save(); err != nil {
		f.failed("note", err)
	}
	return ""
}

// missing says that an entry's file is certainly not there.
func (f *files) missing(one *entry) bool {
	dir, name, err := f.folder(one.place, false)
	if err == nil {
		_, err = dir.Lstat(name)
		dir.Close()
	}
	return errors.Is(err, os.ErrNotExist)
}

// content is what a file has, if it is still as it was written.
func (f *files) content(one *entry) (string, bool) {
	dir, name, err := f.folder(one.place, false)
	if err != nil {
		return "", false
	}
	defer dir.Close()
	info, err := dir.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || markOf(info) != one.mark || info.Size() > contentMax {
		return "", false
	}
	text, err := dir.ReadFile(name)
	return string(text), err == nil
}

// folder opens the folder a file is in, one step at a time from the home folder, and says
// the file's name in it. create makes the folders that are not there, for the account alone.
//
// ⚠ NO STEP IS A LINK. One could lead out of the home folder, or into the agent's own.
func (f *files) folder(where place, create bool) (*os.Root, string, error) {
	if where.refused() != "" {
		return nil, "", errRefusedPath
	}
	if where.Path == "" {
		if create {
			if err := state.EnsureDir(f.dir); err != nil {
				return nil, "", err
			}
		}
		dir, err := os.OpenRoot(f.dir)
		return dir, where.Name, err
	}
	path := where.Path
	dir, err := os.OpenRoot(f.home)
	if err != nil {
		return nil, "", err
	}
	parts := strings.Split(path, "/")
	for _, part := range parts[:len(parts)-1] {
		next, err := step(dir, part, create)
		dir.Close()
		if err != nil {
			return nil, "", err
		}
		dir = next
		if f.isOwn(dir) {
			dir.Close()
			return nil, "", errRefusedPath
		}
	}
	name := parts[len(parts)-1]
	if info, err := dir.Lstat(name); err == nil && f.isOwnInfo(info) {
		dir.Close()
		return nil, "", errRefusedPath
	}
	return dir, name, nil
}

func step(dir *os.Root, name string, create bool) (*os.Root, error) {
	seen, err := dir.Lstat(name)
	if errors.Is(err, os.ErrNotExist) && create {
		if err = dir.Mkdir(name, state.DirMode); err == nil || errors.Is(err, os.ErrExist) {
			seen, err = dir.Lstat(name)
		}
	}
	if err != nil {
		return nil, err
	}
	if !seen.IsDir() {
		return nil, errRefusedPath
	}
	next, err := dir.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	if opened, err := next.Stat("."); err != nil || !os.SameFile(seen, opened) {
		next.Close()
		return nil, errRefusedPath
	}
	return next, nil
}

func (f *files) isOwn(dir *os.Root) bool {
	info, err := dir.Stat(".")
	return err != nil || f.isOwnInfo(info)
}

func (f *files) isOwnInfo(info os.FileInfo) bool {
	return slices.ContainsFunc(f.own, func(path string) bool {
		own, err := os.Stat(path)
		return err == nil && os.SameFile(info, own)
	})
}

// ownFolders are where an agent keeps its settings and state by default; this one's may be
// elsewhere (Options.Own), and another's here.
var ownFolders = []string{".config/pdmux", ".local/state/pdmux"}

// pathAllowed says whether a path can be a credential's: a file below the home folder.
func pathAllowed(path string) bool {
	if path == "" || utf8.RuneCountInString(path) > pathMax || strings.ContainsAny(path, "\\\x00") || strings.HasPrefix(path, "~") {
		return false
	}
	for part := range strings.SplitSeq(path, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	lower := strings.ToLower(path)
	return !slices.ContainsFunc(ownFolders, func(own string) bool {
		return lower == own || strings.HasPrefix(lower, own+"/")
	})
}

// samePath says whether two paths are one file: macOS ignores case.
func samePath(a, b string) bool {
	return a == b || runtime.GOOS == "darwin" && strings.EqualFold(a, b)
}

var tempShape = regexp.MustCompile(`^\.pdmux-credential-[0-9a-f]{16}$`)

func tempName() string {
	raw := make([]byte, 8)
	_, _ = rand.Read(raw)
	return fmt.Sprintf(".pdmux-credential-%s", hex.EncodeToString(raw))
}
