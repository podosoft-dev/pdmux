package activity

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// HookRecord is what an AI CLI's hook last reported for a terminal.
type HookRecord struct {
	Adapter string `json:"adapter"`
	State   string `json:"state"`
	Event   string `json:"event"`
	// At is Unix milliseconds.
	At int64 `json:"at"`
	// PID is the AI CLI's process. A record whose process no longer owns the
	// terminal belongs to an earlier run and is ignored.
	PID    int    `json:"pid"`
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
	// Ask is what the CLI is asking, held from the event that asked until one
	// that is not about the same wait. AskID is the tool call it came from.
	// ⚠ IT CAN HOLD SECRETS: it lives only in this user-only file, never in a log.
	Ask   *protocol.MuxAsk `json:"ask,omitempty"`
	AskID string           `json:"askId,omitempty"`
	// Ended is how the last turn ended, "" when the last event does not say.
	Ended string `json:"ended,omitempty"`
	// PromptAt is when a prompt was last submitted, Unix milliseconds.
	PromptAt int64 `json:"promptAt,omitempty"`
	// PromptTag is the tag that prompt began with (HookUpdate); never its text.
	PromptTag string `json:"promptTag,omitempty"`
	// Transcript and PromptID say where the agent finds that prompt's row in the
	// CLI's transcript (transcript.go). Only where, never what it says.
	Transcript string `json:"transcript,omitempty"`
	PromptID   string `json:"promptId,omitempty"`
	// Earlier are the prompts of this run before the latest one, oldest first,
	// at most promptsKept-1: each is judged by its own row, so a prompt the CLI
	// submits right after a person's does not hide the person's. Dropped is the
	// newest prompt pushed out of them; the agent judges it by the tag rule
	// unless it read its row before.
	Earlier []PromptMark `json:"earlier,omitempty"`
	Dropped *PromptMark  `json:"dropped,omitempty"`
}

// PromptMark is one prompt the hook could not tell was the CLI's own: when
// (Unix milliseconds), its tag, and where its row is (HookRecord.Transcript,
// PromptID).
type PromptMark struct {
	At         int64  `json:"at"`
	Tag        string `json:"tag,omitempty"`
	Transcript string `json:"transcript,omitempty"`
	ID         string `json:"id,omitempty"`
}

// promptsKept is how many prompts a record holds, the latest among them. A
// mark is at most about 4.3 KB (a 4096-byte path), so a record stays far
// below recordMax.
const promptsKept = 8

// Prompts are the record's prompts, oldest first: a dropped one, the earlier
// ones, then the latest.
func (r HookRecord) Prompts() []PromptMark {
	var marks []PromptMark
	if r.Dropped != nil {
		marks = append(marks, *r.Dropped)
	}
	marks = append(marks, r.Earlier...)
	if r.PromptAt > 0 {
		marks = append(marks, PromptMark{At: r.PromptAt, Tag: r.PromptTag, Transcript: r.Transcript, ID: r.PromptID})
	}
	return marks
}

// recordMax bounds a record file; anything larger was not written by a hook.
// An ask at the contract's limits is about 150 KB of UTF-8 before escaping.
const recordMax = 1 << 20

// HookStore keeps one record per terminal in a directory only this user can
// read: hooks run as the person, and so does the agent that reads them.
type HookStore struct {
	Dir string
}

// DefaultHookDir is where hooks and the agent meet. It is derived from the
// home directory alone, never from the environment: PDMUX_STATE_DIR is removed
// from the shells the agent starts, and TMPDIR differs between a launchd agent
// and a CLI in a tmux server somebody started over ssh, so either would put the
// two sides in different places with nothing to say so.
func DefaultHookDir() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(os.TempDir(), fmt.Sprintf("pdmux-activity-%d", os.Getuid()))
	}
	if runtime.GOOS == "darwin" {
		return filepath.Join(home, "Library", "Caches", "pdmux", "activity")
	}
	return filepath.Join(home, ".cache", "pdmux", "activity")
}

// NativeKey names a native session's terminal.
func NativeKey(sessionID string) string { return "n-" + sessionID }

// TmuxKey names a tmux pane for the life of its server: the socket, the server
// (ServerIdentity) and the pane id.
//
// ⚠ PANE IDS RESTART AT %0 ON EVERY TMUX SERVER, AND THE SOCKET PATH STAYS. A key
// of the socket and the pane alone outlived its server: a server started again
// gave a new session the key of an old one, and the new session's hook wrote
// its commands and paths into the old session's tool record (measured
// 2026-12-14). Within one server tmux never gives a pane id twice, so the server
// makes the key unique to the pane's life.
//
// The socket stays a part of its own, so the records of a server that is gone
// can be found by their socket when another server answers on it
// (Observer.ServerSeen).
func TmuxKey(socket, server, pane string) string {
	return TmuxSocketPrefix(socket) + shortHash(server, 4) + "-" + strings.TrimPrefix(pane, "%")
}

// TmuxSocketPrefix is how every tmux key of one socket starts.
func TmuxSocketPrefix(socket string) string {
	return "t-" + shortHash(socket, 6) + "-"
}

func shortHash(value string, size int) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:size])
}

// ServerIdentity names one run of a tmux server: its pid and, where this
// platform can read it, the process's start time, so a pid used again by a
// later server is still another server. Both sides compute it the same way
// from the pid alone: the hook from TMUX, which tmux sets to
// `socket,server pid,session`, and the agent from tmux's `#{pid}`. Neither can
// read tmux's own `#{start_time}` without running tmux, which a hook must not
// wait on.
func ServerIdentity(pid int) string {
	if pid <= 0 {
		return ""
	}
	if started, ok := processStart(pid); ok {
		return strconv.Itoa(pid) + "." + started
	}
	return strconv.Itoa(pid)
}

// KeyFromEnv names the terminal a hook runs in, from the environment its CLI
// inherited: a tmux pane first, since a tmux client inside a native session
// puts the CLI in the pane, then a native session. ok is false outside both,
// and for a TMUX that does not name its server.
func KeyFromEnv(getenv func(string) string) (string, bool) {
	if pane, tmux := getenv("TMUX_PANE"), getenv("TMUX"); pane != "" && tmux != "" {
		fields := strings.Split(tmux, ",")
		if len(fields) < 2 {
			return "", false
		}
		pid, err := strconv.Atoi(fields[1])
		if err != nil || pid <= 0 {
			return "", false
		}
		return TmuxKey(fields[0], ServerIdentity(pid), pane), true
	}
	if id := getenv("PDMUX_SESSION_ID"); validKey(id) {
		return NativeKey(id), true
	}
	return "", false
}

func validKey(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for _, r := range id {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-') {
			return false
		}
	}
	return true
}

// ensure makes the directory, and refuses one somebody else made or opened:
// a record there decides what the dashboard says this person's session is doing.
func (s *HookStore) ensure() error {
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return err
	}
	return s.private()
}

func (s *HookStore) path(key string) (string, error) {
	if !strings.HasPrefix(key, "n-") && !strings.HasPrefix(key, "t-") || !validKey(key) {
		return "", errors.New("invalid activity key")
	}
	return filepath.Join(s.Dir, key+".json"), nil
}

// Write replaces a terminal's record atomically.
func (s *HookStore) Write(key string, record HookRecord) error {
	file, err := s.path(key)
	if err != nil {
		return err
	}
	if err := s.ensure(); err != nil {
		return err
	}
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	temporary, err := os.CreateTemp(s.Dir, ".record-*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if _, err := temporary.Write(data); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), file)
}

// Apply records one hook event of the CLI process pid for a terminal, at
// atMs (Unix milliseconds), keeping what the previous record of the same run
// still says: the time of the last prompt, and a question that this event is
// part of the same wait for.
//
// ⚠ TWO HOOKS OF ONE TERMINAL CAN RUN AT ONCE (a prompt and the event before
// it), and each reads, changes and replaces the record. Without the lock the
// second replace put back a record that never saw the first one's mark: 157 of
// 300 tries lost a prompt mark. The lock is waited on for hookLockWait at most,
// as the CLI runs a hook under a 3 s timeout; past that the write goes ahead
// unlocked, as it did before.
func (s *HookStore) Apply(key, adapter string, update HookUpdate, pid int, atMs int64) error {
	if _, err := s.path(key); err != nil {
		return err
	}
	if err := s.ensure(); err != nil {
		return err
	}
	if unlock, err := s.lock(key, hookLockWait); err == nil {
		defer unlock()
	}
	record := HookRecord{
		Adapter: adapter, State: update.State, Event: update.Event, At: atMs,
		PID: pid, Model: update.Model, Effort: update.Effort, Ended: update.Ended,
	}
	previous, ok := s.Read(key)
	if ok && previous.PID == pid {
		record.PromptAt, record.PromptTag = previous.PromptAt, previous.PromptTag
		record.Transcript, record.PromptID = previous.Transcript, previous.PromptID
		record.Earlier, record.Dropped = previous.Earlier, previous.Dropped
		if update.KeepAsk {
			record.Ask, record.AskID = previous.Ask, previous.AskID
		}
	}
	if update.Prompt {
		if record.PromptAt > 0 {
			record.Earlier = append(record.Earlier, PromptMark{At: record.PromptAt, Tag: record.PromptTag, Transcript: record.Transcript, ID: record.PromptID})
			if over := len(record.Earlier) - (promptsKept - 1); over > 0 {
				dropped := record.Earlier[over-1]
				record.Dropped, record.Earlier = &dropped, record.Earlier[over:]
			}
		}
		record.PromptAt, record.PromptTag = atMs, update.PromptTag
		record.Transcript, record.PromptID = update.Transcript, update.PromptID
	}
	if update.Ask != nil && !holdsAskFor(record, update) {
		record.Ask, record.AskID = update.Ask, update.AskID
	}
	return s.Write(key, record)
}

// holdsAskFor is whether the record already holds the ask this event repeats:
// the permission request that follows a question or a plan describes the same
// question or plan, with no tool call id (see askOf), and the one already held
// came first and is kept.
func holdsAskFor(record HookRecord, update HookUpdate) bool {
	held := record.Ask
	if held == nil || held.Kind == AskPermission || held.Kind != update.Ask.Kind {
		return false
	}
	return record.AskID == "" || update.AskID == "" || record.AskID == update.AskID
}

// hookLockWait bounds how long a hook waits on another hook's lock. A hook
// holds it for the milliseconds a read and a rename take, and the CLI kills a
// hook that runs 3 s (hookTimeoutSeconds in internal/cli), which frees its lock.
const hookLockWait = time.Second

// lockPath is the file a terminal's hooks lock, beside its record. It is never
// replaced: the record is, by a rename, and a lock on it would be on a file the
// next reader no longer opens.
func (s *HookStore) lockPath(key string) (string, error) {
	if _, err := s.path(key); err != nil {
		return "", err
	}
	return filepath.Join(s.Dir, key+".lock"), nil
}

// Remove drops a terminal's record and its note mark, as when its CLI ends.
func (s *HookStore) Remove(key string) error {
	file, err := s.path(key)
	if err != nil {
		return err
	}
	for _, path := range []string{file, notePath(file)} {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// NoteMark is what a terminal's CLI was last told about its session's notes: the
// unread count, and when the hook last asked (Unix milliseconds).
type NoteMark struct {
	Unread  int   `json:"unread"`
	AskedAt int64 `json:"askedAt"`
}

func notePath(record string) string { return strings.TrimSuffix(record, ".json") + ".notes" }

// ReadNoteMark is a terminal's note mark; the zero mark when there is none to trust.
func (s *HookStore) ReadNoteMark(key string) NoteMark {
	file, err := s.path(key)
	if err != nil || s.private() != nil {
		return NoteMark{}
	}
	// A regular file only: reading a FIFO somebody put there would hold the CLI's hook.
	info, err := os.Stat(notePath(file))
	if err != nil || !info.Mode().IsRegular() || info.Size() > 256 {
		return NoteMark{}
	}
	data, err := os.ReadFile(notePath(file))
	if err != nil {
		return NoteMark{}
	}
	var mark NoteMark
	if json.Unmarshal(data, &mark) != nil || mark.Unread < 0 {
		return NoteMark{}
	}
	return mark
}

// WriteNoteMark replaces a terminal's note mark.
func (s *HookStore) WriteNoteMark(key string, mark NoteMark) error {
	file, err := s.path(key)
	if err != nil {
		return err
	}
	if err := s.ensure(); err != nil {
		return err
	}
	data, _ := json.Marshal(mark)
	temporary, err := os.CreateTemp(s.Dir, ".notes-*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if _, err := temporary.Write(data); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), notePath(file))
}

// Read is a terminal's record. ok is false when there is none, or none to trust.
func (s *HookStore) Read(key string) (HookRecord, bool) {
	file, err := s.path(key)
	if err != nil || s.private() != nil {
		return HookRecord{}, false
	}
	info, err := os.Stat(file)
	if err != nil || !info.Mode().IsRegular() || info.Size() > recordMax {
		return HookRecord{}, false
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return HookRecord{}, false
	}
	var record HookRecord
	if json.Unmarshal(data, &record) != nil || !hookStates[record.State] {
		return HookRecord{}, false
	}
	return record, true
}

// Prune removes records nobody has written for a day: terminals that are gone.
func (s *HookStore) Prune(now time.Time) {
	if s.private() != nil {
		return
	}
	entries, err := os.ReadDir(s.Dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if err == nil && now.Sub(info.ModTime()) > 24*time.Hour {
			_ = os.Remove(filepath.Join(s.Dir, entry.Name()))
		}
	}
}

// hookStates are the states a record may carry.
var hookStates = map[string]bool{StateIdle: true, StateBusy: true, StateWaiting: true}
