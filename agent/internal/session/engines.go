package session

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"syscall"

	"github.com/podosoft-dev/pdmux/agent/internal/semver"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// An engine never gives up a running program, so an update cannot replace an
// engine that still has sessions. Instead the newer engine starts beside it:
//
//   - Root is where an engine normally serves. Agents of any version find it there.
//   - Root/slots/<id> holds a newer engine while an older one in Root still runs
//     programs. A slot is used once; the engine that starts next after it
//     stopped removes it.
//
// The client treats the engines as one: lists are merged, a session is reached
// in the engine that has it, and a new session starts in the newest engine.
// Older engines take no new sessions and stop on their own once idle.

const slotsDirectory = "slots"

var slotName = regexp.MustCompile(`^[0-9a-f]{24}$`)

// engineDirs lists Root and every slot directory, Root first.
func engineDirs(root string) []string {
	dirs, _ := allEngineDirs(root)
	return dirs
}

// allEngineDirs is engineDirs, and whether that is every one: a slots directory that could
// not be read (no file descriptor left, an I/O error) may hold engines nobody then asks.
func allEngineDirs(root string) ([]string, bool) {
	dirs := []string{root}
	entries, err := os.ReadDir(filepath.Join(root, slotsDirectory))
	if err != nil {
		return dirs, errors.Is(err, fs.ErrNotExist)
	}
	for _, entry := range entries {
		if entry.IsDir() && slotName.MatchString(entry.Name()) {
			dirs = append(dirs, filepath.Join(root, slotsDirectory, entry.Name()))
		}
	}
	return dirs, true
}

// engineBase is the Root an engine directory belongs to.
func engineBase(dir string) string {
	parent := filepath.Dir(dir)
	if filepath.Base(parent) == slotsDirectory && slotName.MatchString(filepath.Base(dir)) {
		return filepath.Dir(parent)
	}
	return dir
}

func newSlot(root string) (string, error) {
	if err := secureDirectory(filepath.Join(root, slotsDirectory)); err != nil {
		return "", err
	}
	var id [12]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", err
	}
	return filepath.Join(root, slotsDirectory, hex.EncodeToString(id[:])), nil
}

// newerVersion reports whether a is a newer engine version than b.
func newerVersion(a, b string) bool {
	order, valid := semver.CompareStrings(a, b)
	return valid && order > 0
}

type runningEngine struct {
	dir     string
	version string
}

// skippable is an engine directory that does not answer: nothing serves there,
// or, for a slot, anything else that keeps it from answering. Root's other
// errors are reported, as they were when Root was the only engine.
func (c *Client) skippable(dir string, err error) bool {
	return err.Error() == "SESSION_ENGINE_NOT_RUNNING" || dir != c.Root
}

func (c *Client) running(ctx context.Context) ([]runningEngine, error) {
	var engines []runningEngine
	for _, dir := range engineDirs(c.Root) {
		reply, err := c.requestAt(ctx, dir, Request{Action: "ping"})
		if err != nil {
			if c.skippable(dir, err) {
				continue
			}
			return nil, err
		}
		engines = append(engines, runningEngine{dir: dir, version: reply.Version})
	}
	return engines, nil
}

type engineList struct {
	dir   string
	reply Reply
}

// engineAnswer is what came of asking the engine in one directory for its sessions.
type engineAnswer struct {
	engineList
	// left is an engine left out of the lists, and silent one of those that may be running.
	left, silent bool
	// err is Root's own error, which is reported.
	err error
}

func (a engineAnswer) has(id string) bool {
	return slices.ContainsFunc(a.reply.Sessions, func(info Info) bool { return info.ID == id })
}

func (c *Client) askList(ctx context.Context, dir string, activity bool) engineAnswer {
	answer := engineAnswer{engineList: engineList{dir: dir}}
	reply, err := c.requestAt(ctx, dir, Request{Action: "list", Activity: activity})
	if err != nil && c.skippable(dir, err) {
		answer.left, answer.silent = true, !engineGone(ctx, dir)
		return answer
	}
	if err == nil && dir == c.Root {
		err = c.applyNames(&reply)
	}
	if err != nil {
		answer.err = err
		return answer
	}
	answer.reply = reply
	return answer
}

// askLists asks every engine for its sessions at the same time, so that engines which accept
// and never answer cost one deadline together and not one each. The answers are in the order
// of engineDirs, whichever came first; all is what allEngineDirs says.
//
// An answer that is enough ends the requests still open. Those then read as engines that gave
// no answer, so the caller may use only the answer that was enough.
func (c *Client) askLists(ctx context.Context, activity bool, enough func(engineAnswer) bool) (answers []engineAnswer, all bool) {
	dirs, all := allEngineDirs(c.Root)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	answers = make([]engineAnswer, len(dirs))
	var asked sync.WaitGroup
	for i, dir := range dirs {
		asked.Go(func() {
			answers[i] = c.askList(ctx, dir, activity)
			if enough(answers[i]) {
				cancel()
			}
		})
	}
	asked.Wait()
	return answers, all
}

// listsWith asks every engine for its sessions, Root's shown by catalog name, and for each
// session's Activity when activity is set.
// An engine older than Activity answers without it.
//
// partial says that an engine left out of the answer may be running: what it holds is
// unknown, which is not the same as nothing.
func (c *Client) listsWith(ctx context.Context, activity bool) (lists []engineList, partial bool, err error) {
	return listsOf(c.askLists(ctx, activity, func(answer engineAnswer) bool { return answer.err != nil }))
}

func listsOf(answers []engineAnswer, all bool) (lists []engineList, partial bool, err error) {
	partial = !all
	for _, answer := range answers {
		switch {
		case answer.err != nil:
			return nil, false, answer.err
		case answer.left:
			partial = partial || answer.silent
		default:
			lists = append(lists, answer.engineList)
		}
	}
	return lists, partial, nil
}

// engineGone says that nothing serves in dir: no endpoint there, or one that nothing listens
// on. Any other failure to connect (no time left, a full queue) is an engine that may be there,
// and so is one that takes a connection now and did not answer a moment ago.
//
// ⚠ "REFUSED" ALONE IS NOT "NOTHING LISTENS": macOS also refuses when a stopped engine's queue is
// full, and a cleaned /tmp takes the socket of an engine that runs. An engine holds its lock for as
// long as it lives, so the lock decides.
func engineGone(ctx context.Context, dir string) bool {
	raw, err := os.ReadFile(filepath.Join(dir, "endpoint.json"))
	if err != nil {
		return errors.Is(err, fs.ErrNotExist)
	}
	var metadata endpoint
	if json.Unmarshal(raw, &metadata) != nil || metadata.Address == "" {
		return false
	}
	connection, err := dial(ctx, metadata.Address)
	if err == nil {
		connection.Close()
		return false
	}
	if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ECONNREFUSED) {
		return false
	}
	unlock, err := lockEngine(dir)
	if err != nil {
		return false
	}
	unlock()
	return true
}

func (c *Client) Request(ctx context.Context, r Request) (Reply, error) {
	switch r.Action {
	case "list":
		return c.listAll(ctx, r.Activity)
	case "ping":
		return c.pingNewest(ctx)
	case "shutdown":
		return c.shutdownAll(ctx)
	case "rename":
		return c.rename(ctx, r)
	case "history", "terminate", "end-untyped", "tail", "send":
		// Asked of the engine running the session: a session in an older
		// engine's slot is not in the current one, which would answer
		// SESSION_NOT_FOUND. An engine older than `tail` answers
		// INVALID_SESSION_ACTION, and the caller falls back to `history`;
		// one older than `send` cannot take automated input at all, and one older
		// than `end-untyped` ends nothing for it.
		dir, err := c.owner(ctx, r.ID)
		if err != nil {
			return Reply{}, err
		}
		reply, err := c.requestAt(ctx, dir, r)
		if err == nil && dir == c.Root {
			err = c.applyNames(&reply)
		}
		return reply, err
	}
	reply, err := c.request(ctx, r)
	if err == nil {
		err = c.applyNames(&reply)
	}
	return reply, err
}

func (c *Client) listAll(ctx context.Context, activity bool) (Reply, error) {
	lists, partial, err := c.listsWith(ctx, activity)
	if err != nil {
		return Reply{}, err
	}
	if len(lists) == 0 {
		return Reply{Partial: partial}, fmt.Errorf("SESSION_ENGINE_NOT_RUNNING")
	}
	merged := Reply{Protocol: Protocol, Type: "result", Partial: partial}
	seen := make(map[string]bool)
	for _, list := range lists {
		if merged.Version == "" || newerVersion(list.reply.Version, merged.Version) {
			merged.Version = list.reply.Version
		}
		for _, info := range list.reply.Sessions {
			if !seen[info.ID] {
				seen[info.ID] = true
				merged.Sessions = append(merged.Sessions, info)
			}
		}
	}
	sort.SliceStable(merged.Sessions, func(i, j int) bool {
		if merged.Sessions[i].Name != merged.Sessions[j].Name {
			return merged.Sessions[i].Name < merged.Sessions[j].Name
		}
		return merged.Sessions[i].ID < merged.Sessions[j].ID
	})
	return merged, nil
}

// pingNewest answers for the newest running engine.
func (c *Client) pingNewest(ctx context.Context) (Reply, error) {
	engines, err := c.running(ctx)
	if err != nil {
		return Reply{}, err
	}
	if len(engines) == 0 {
		return Reply{}, fmt.Errorf("SESSION_ENGINE_NOT_RUNNING")
	}
	newest := engines[0]
	for _, e := range engines[1:] {
		if newerVersion(e.version, newest.version) {
			newest = e
		}
	}
	return Reply{Protocol: Protocol, Type: "result", Version: newest.version}, nil
}

// shutdownAll stops every idle engine and reports SESSION_ENGINE_BUSY while any
// engine still runs programs.
func (c *Client) shutdownAll(ctx context.Context) (Reply, error) {
	engines, err := c.running(ctx)
	if err != nil {
		return Reply{}, err
	}
	if len(engines) == 0 {
		return Reply{}, fmt.Errorf("SESSION_ENGINE_NOT_RUNNING")
	}
	var reply Reply
	var busy error
	for _, e := range engines {
		answer, err := c.requestAt(ctx, e.dir, Request{Action: "shutdown"})
		if err != nil {
			if err.Error() != "SESSION_ENGINE_BUSY" {
				return Reply{}, err
			}
			busy = err
			continue
		}
		reply = answer
	}
	return reply, busy
}

// ErrOwnerUnknown is for a session that no engine that answered has, while another engine,
// which may run it, did not answer.
//
// ⚠ IT IS NOT SESSION_NOT_FOUND. That code says that the session is gone: ending it then
// counts as done, and a pane offers a new session under its name.
var ErrOwnerUnknown = errors.New("SESSION_CONNECTION_LOST")

// notFound is the error for a session that no engine that answered has; partial as listsWith
// says it.
func notFound(partial bool) error {
	if partial {
		return ErrOwnerUnknown
	}
	return fmt.Errorf("SESSION_NOT_FOUND")
}

// Find is the session that name names, by its name or its ID, with its Activity.
func (c *Client) Find(ctx context.Context, name string) (Info, error) {
	reply, err := c.listAll(ctx, true)
	for _, info := range reply.Sessions {
		if info.Name == name || strings.EqualFold(info.ID, name) {
			return info, nil
		}
	}
	if err != nil && !reply.Partial {
		return Info{}, err
	}
	return Info{}, notFound(reply.Partial)
}

// holder is the directory of the engine that says it has session id. That engine settles it,
// whatever the others would say: a session of an engine that answers does not wait for one that
// does not. Only a session that no engine names needs every answer; dir is "" then, and lists,
// partial and err are those answers as listsWith gives them.
func (c *Client) holder(ctx context.Context, id string) (dir string, lists []engineList, partial bool, err error) {
	answers, all := c.askLists(ctx, false, func(answer engineAnswer) bool { return answer.has(id) })
	for _, answer := range answers {
		if answer.has(id) {
			return answer.dir, nil, false, nil
		}
	}
	lists, partial, err = listsOf(answers, all)
	return "", lists, partial, err
}

// owner is the directory of the engine running session id (holder).
func (c *Client) owner(ctx context.Context, id string) (string, error) {
	dir, lists, partial, err := c.holder(ctx, id)
	switch {
	case err != nil || dir != "":
		return dir, err
	case len(lists) == 0:
		return "", fmt.Errorf("SESSION_ENGINE_NOT_RUNNING")
	}
	return "", notFound(partial)
}

// heldBySilent says whether an engine left out of lists, which may be running, has a session
// called name. Such an engine answers nothing, but it writes every session it starts and every new
// name in its RestoreFile, so the names of this boot there are the ones it holds. One without the
// file has started none. The error is for a record that cannot be read: then no name is known to
// be free.
func (c *Client) heldBySilent(ctx context.Context, lists []engineList, name string) (bool, error) {
	dirs, all := allEngineDirs(c.Root)
	boot := sys.BootID()
	if !all || boot == "" {
		return false, ErrOwnerUnknown
	}
	for _, dir := range dirs {
		if slices.ContainsFunc(lists, func(list engineList) bool { return list.dir == dir }) || engineGone(ctx, dir) {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, RestoreFile))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		var document restoreDocument
		if err != nil || len(raw) > maxRestoreFileBytes || json.Unmarshal(raw, &document) != nil || document.Version != 1 {
			return false, ErrOwnerUnknown
		}
		if slices.ContainsFunc(document.Entries, func(entry RestoreEntry) bool { return entry.BootID == boot && entry.Name == name }) {
			return true, nil
		}
	}
	return false, nil
}

// rename keeps names unique across engines: each engine only checks its own.
func (c *Client) rename(ctx context.Context, r Request) (Reply, error) {
	unlock, err := c.lockClient(ctx, "session-names.lock")
	if err != nil {
		return Reply{}, err
	}
	defer unlock()
	lists, partial, err := c.listsWith(ctx, false)
	if err != nil {
		return Reply{}, err
	}
	if len(lists) == 0 {
		return Reply{}, fmt.Errorf("SESSION_ENGINE_NOT_RUNNING")
	}
	owner := ""
	for _, list := range lists {
		for _, info := range list.reply.Sessions {
			if info.ID == r.ID {
				owner = list.dir
			} else if info.Name == r.Name {
				return Reply{}, fmt.Errorf("SESSION_EXISTS")
			}
		}
	}
	if owner == "" {
		return Reply{}, notFound(partial)
	}
	if partial {
		if held, err := c.heldBySilent(ctx, lists, r.Name); err != nil {
			return Reply{}, err
		} else if held {
			return Reply{}, fmt.Errorf("SESSION_EXISTS")
		}
	}
	reply, err := c.requestAt(ctx, owner, r)
	if owner != c.Root {
		return reply, err
	}
	if err != nil && err.Error() == "INVALID_SESSION_ACTION" {
		return c.renameLegacy(ctx, r)
	}
	if err == nil {
		err = c.applyNames(&reply)
	}
	return reply, err
}

// Attach reaches a running session wherever it runs. Only a session that has to
// start, or reopen after a restart, needs an engine of this client's version, so
// only then is one ensured: a pane reconnecting to an older engine's session
// starts nothing.
func (c *Client) Attach(ctx context.Context, request Request) (*Attachment, error) {
	if request.ID != "" {
		return c.attachID(ctx, request)
	}
	return c.attachName(ctx, request)
}

// attachID reaches a session by its immutable ID in the engine running it. An
// ID nothing runs may be a session a restart ended: the engine that recorded it
// reopens it, so each engine is asked in turn, the current one first. Not for a
// passive viewer: it only joins what is running, and no engine is asked, or
// started, to bring back a shell nobody would sit at.
func (c *Client) attachID(ctx context.Context, r Request) (*Attachment, error) {
	dir, _, partial, err := c.holder(ctx, r.ID)
	if err != nil {
		return nil, err
	}
	if dir != "" {
		r.Environment = nil // it runs
		return c.attachWithNames(ctx, dir, r)
	}
	if r.Passive {
		return nil, notFound(partial)
	}
	current, err := c.ensure(ctx)
	if err != nil {
		return nil, err
	}
	order := []string{current}
	for _, dir := range engineDirs(c.Root) {
		if dir != current {
			order = append(order, dir)
		}
	}
	for _, dir := range order {
		attachment, err := c.attachWithNames(ctx, dir, r)
		switch {
		case err == nil:
			return attachment, nil
		case err.Error() == "SESSION_NOT_FOUND":
		case dir != current && c.skippable(dir, err):
			// An older engine that stopped meanwhile, or a stale slot.
			partial = partial || !engineGone(ctx, dir)
		default:
			return nil, err
		}
	}
	return nil, notFound(partial)
}

// attachName resolves a visible name across every engine, so one name never
// means two programs. A name no engine has starts in the current engine.
func (c *Client) attachName(ctx context.Context, r Request) (*Attachment, error) {
	unlock, err := c.lockClient(ctx, "session-names.lock")
	if err != nil {
		return nil, err
	}
	defer unlock()
	lists, partial, err := c.listsWith(ctx, false)
	if err != nil {
		return nil, err
	}
	for _, list := range lists {
		for _, info := range list.reply.Sessions {
			if info.Name != r.Name {
				continue
			}
			if r.Action == "create" {
				return nil, fmt.Errorf("SESSION_EXISTS")
			}
			r.ID, r.Action, r.Environment = info.ID, "attach", nil
			return c.attachWithNames(ctx, list.dir, r)
		}
	}
	if r.Action == "attach" {
		return nil, notFound(partial)
	}
	if partial {
		switch held, err := c.heldBySilent(ctx, lists, r.Name); {
		case err != nil:
			return nil, err
		case held && r.Action == "create":
			return nil, fmt.Errorf("SESSION_EXISTS")
		case held:
			return nil, ErrOwnerUnknown // it runs, and no other session may stand in for it
		}
	}
	// Under session-names.lock, so the name stays free until the session starts.
	current, err := c.ensure(ctx)
	if err != nil {
		return nil, err
	}
	if current == c.Root {
		return c.createInRoot(ctx, r)
	}
	return c.attachAt(ctx, current, r)
}
