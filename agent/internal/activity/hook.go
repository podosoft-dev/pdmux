package activity

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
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
	// Calls are the tool calls of this turn that started and did not end,
	// AskCalls the calls the held ask belongs to, and Queued the asks of other
	// calls that came while it was open, earliest first (hook_calls.go).
	// ⚠ QUEUED ASKS HOLD WHAT ASK HOLDS: secrets too.
	Calls    []HookCall  `json:"calls,omitempty"`
	AskCalls []string    `json:"askCalls,omitempty"`
	Queued   []QueuedAsk `json:"queued,omitempty"`
	// Ended is how the last turn ended, "" when the last event does not say.
	Ended string `json:"ended,omitempty"`
	// Refused is the question the latest event closed unanswered
	// (HookUpdate.Refused): when it was last reported open and the tool it named.
	// Ask is gone by then; nothing else of the question is kept. A question no
	// event reported open (no PermissionRequest came before the Interrupt) is
	// kept too, at the Interrupt's own time and with no tool: the reason alone
	// says a permission question was denied.
	Refused *RefusedAsk `json:"refused,omitempty"`
	// Answered is the last question or plan of this run that was answered (hook_answer.go). A
	// dispatch that typed the answer reads it after the event, so later events keep it.
	Answered *AnsweredAsk `json:"answered,omitempty"`
	// Rest is how the main conversation's last turn ended and what it left
	// running, which a subagent's later events do not change (background.go).
	Rest TurnRest `json:"rest,omitzero"`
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
	// Conversation is the CLI's current conversation as its hooks named it,
	// and ConversationTranscript the path of its transcript: the latest event
	// that named one wins, so a new conversation (`/clear`, a resume) replaces
	// the old. Kept for one process (PID), like the prompts.
	Conversation           string `json:"conversation,omitempty"`
	ConversationTranscript string `json:"conversationTranscript,omitempty"`
	// ConversationAt is when an event last said that the terminal shows that conversation, Unix
	// milliseconds; 0 when none did (HookUpdate.OnScreen).
	ConversationAt int64 `json:"conversationAt,omitempty"`
	// Seq is when the event that set the state reached its hook, on the host's
	// monotonic clock (Stamp), and PromptSeq the same for the latest prompt. An
	// event that reached its hook earlier never replaces what a later one said
	// (HookStore.ApplyAt). A record written before these were kept has 0.
	Seq       int64 `json:"seq,omitempty"`
	PromptSeq int64 `json:"promptSeq,omitempty"`
	// Boot is the boot the stamps were read in (BootID). The monotonic clock
	// starts again at every boot, so a record left from an earlier boot never
	// outranks an event of this one, whatever its stamps say. A record that
	// says none is placed by when it was written (unmarkedBoot).
	Boot string `json:"boot,omitempty"`
}

// RefusedAsk is a question an event closed unanswered: At is when the CLI last
// reported it open (Unix milliseconds), Tool the tool it named, "" for none.
type RefusedAsk struct {
	At   int64  `json:"at"`
	Tool string `json:"tool,omitempty"`
}

// PromptMark is one prompt the hook could not tell was the CLI's own: when
// (Unix milliseconds), its tag, where its row is (HookRecord.Transcript,
// PromptID), and when it reached its hook (Seq, see HookRecord.Seq).
type PromptMark struct {
	At         int64  `json:"at"`
	Tag        string `json:"tag,omitempty"`
	Transcript string `json:"transcript,omitempty"`
	ID         string `json:"id,omitempty"`
	Seq        int64  `json:"seq,omitempty"`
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
		marks = append(marks, PromptMark{At: r.PromptAt, Tag: r.PromptTag, Transcript: r.Transcript, ID: r.PromptID, Seq: r.PromptSeq})
	}
	return marks
}

// withPrompts is the record holding marks, oldest first, as its prompts: the
// last is the latest, up to promptsKept-1 before it are Earlier, and the one
// before those is Dropped.
func (r HookRecord) withPrompts(marks []PromptMark) HookRecord {
	r.Dropped, r.Earlier = nil, nil
	r.PromptAt, r.PromptTag, r.Transcript, r.PromptID, r.PromptSeq = 0, "", "", "", 0
	if len(marks) == 0 {
		return r
	}
	latest := marks[len(marks)-1]
	r.PromptAt, r.PromptTag, r.Transcript, r.PromptID, r.PromptSeq = latest.At, latest.Tag, latest.Transcript, latest.ID, latest.Seq
	earlier := marks[:len(marks)-1]
	if over := len(earlier) - (promptsKept - 1); over > 0 {
		dropped := earlier[over-1]
		r.Dropped, earlier = &dropped, earlier[over:]
	}
	if len(earlier) > 0 {
		r.Earlier = append([]PromptMark(nil), earlier...)
	}
	return r
}

// unionPrompts is every prompt of records, each once, in the order they reached
// their hooks (Seq); marks kept before Seq was, all 0, stay first in the order
// they were found.
func unionPrompts(records []HookRecord) []PromptMark {
	var marks []PromptMark
	seen := map[PromptMark]bool{}
	for _, record := range records {
		for _, mark := range record.Prompts() {
			if !seen[mark] {
				seen[mark] = true
				marks = append(marks, mark)
			}
		}
	}
	sort.SliceStable(marks, func(i, j int) bool { return marks[i].Seq < marks[j].Seq })
	return marks
}

// recordMax bounds a record file; anything larger was not written by a hook.
// An ask at the contract's limits is about 150 KB of UTF-8 before escaping.
const recordMax = 1 << 20

// HookStore keeps one record per terminal in a directory only this user can
// read: hooks run as the person, and so does the agent that reads them.
type HookStore struct {
	Dir string
	// stall, in a test, runs after the record is read and before it is
	// written: a hook the scheduler stopped there.
	stall func()
	// boot, in a test, is the boot this store runs in (BootID otherwise).
	boot func() string
	// began, in a test, is when this boot began, Unix milliseconds, and
	// whether it could be read (BootBegan otherwise).
	began func() (int64, bool)
}

var (
	bootOnce sync.Once
	bootID   string
)

// BootID is the kernel's id of the boot this process runs in, read once, or
// "" where there is none to read.
func BootID() string {
	bootOnce.Do(func() { bootID = readBootID() })
	return bootID
}

// BootBegan is when the boot this process runs in began, Unix milliseconds,
// as the system says, and whether it could be read.
func BootBegan() (int64, bool) { return readBootBegan() }

// earlierBoot is the boot of a record that says none and was written before
// this boot began (unmarkedBoot). No kernel's id looks like it.
const earlierBoot = "earlier"

// unmarkedBoot is the boot of a record that says none (Boot ""), written at
// at (Unix milliseconds): one an agent wrote before records said their boot,
// or such an agent's hook during the update.
//
// ⚠ AN UPDATE HAPPENS WITH LIVE SESSIONS. Read as another boot's, the first
// event after the update dropped a held question and the prompt marks of a
// session that was waiting for an answer. So a record that says no boot is
// this boot's when it was written at or after this boot began, by the system's
// clock, and an earlier boot's before it. Where the start of the boot cannot
// be read, it is this boot's, as every record was before records said one.
func (s *HookStore) unmarkedBoot(at int64) string {
	began, ok := BootBegan()
	if s.began != nil {
		began, ok = s.began()
	}
	if !ok || at >= began {
		return s.currentBoot()
	}
	return earlierBoot
}

// currentBoot is the boot this store's hooks and reader run in.
func (s *HookStore) currentBoot() string {
	if s.boot != nil {
		return s.boot()
	}
	return BootID()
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

// Apply is ApplyAt for an event that reaches its hook now.
func (s *HookStore) Apply(key, adapter string, update HookUpdate, pid int, atMs int64) error {
	return s.ApplyAt(key, adapter, update, pid, atMs, Stamp())
}

// ApplyAt records one hook event of the CLI process pid for a terminal, at
// atMs (Unix milliseconds), that reached its hook at stamp (Stamp), keeping
// what the previous record of the same run still says: the time of the last
// prompt, and a question that this event is part of the same wait for.
//
// ⚠ TWO HOOKS OF ONE TERMINAL CAN RUN AT ONCE (a prompt and the event before
// it), and each reads, changes and replaces the record. Without the lock the
// second replace put back a record that never saw the first one's mark: 157 of
// 300 tries lost a prompt mark. The lock is waited on for hookLockWait at most,
// as the CLI runs a hook under a 3 s timeout.
//
// ⚠ A LATE WRITER NEVER REPLACES A NEWER STATE. Measured 2026-12-14: a hook
// that held the lock past the bound wrote its busy record after the Stop that
// gave up waiting had written idle, and a run waiting for idle waited to its
// limit. So the order is the order the events reached their hooks, on one
// clock (stamp), never the order the files were written:
//   - a writer past the bound does not replace the record; it leaves its record
//     beside it (writeLate), and a reader takes the latest of them;
//   - a writer whose event is older than the record it reads keeps that
//     record's state and adds only its prompt, in its place.
func (s *HookStore) ApplyAt(key, adapter string, update HookUpdate, pid int, atMs, stamp int64) error {
	if _, err := s.path(key); err != nil {
		return err
	}
	if err := s.ensure(); err != nil {
		return err
	}
	unlock, err := s.lock(key, hookLockWait)
	locked := err == nil
	if locked {
		defer unlock()
	}
	previous, late, ok := s.read(key)
	if s.stall != nil {
		s.stall()
	}
	record := nextRecord(previous, ok, adapter, update, pid, atMs, stamp, s.currentBoot())
	if !locked {
		return s.writeLate(key, record)
	}
	if err := s.Write(key, record); err != nil {
		return err
	}
	s.dropLate(key, late)
	return nil
}

// nextRecord is the record after one event, from the one before it. A record
// from another boot is not this run's, whatever its PID, and never outranks.
func nextRecord(previous HookRecord, ok bool, adapter string, update HookUpdate, pid int, atMs, stamp int64, boot string) HookRecord {
	sameBoot := previous.Boot == boot
	if ok && sameBoot && previous.Seq > stamp {
		// A later event already spoke. An earlier run's event changes nothing;
		// this run's adds its prompt, where it belongs among the others.
		if previous.PID != pid {
			return previous
		}
		if atMs > previous.ConversationAt {
			previous.name(update, atMs)
		}
		previous.Rest = previous.Rest.after(update, stamp)
		if !update.Prompt {
			return previous
		}
		mark := PromptMark{At: atMs, Tag: update.PromptTag, Transcript: update.Transcript, ID: update.PromptID, Seq: stamp}
		return previous.withPrompts(unionPrompts([]HookRecord{previous, HookRecord{}.withPrompts([]PromptMark{mark})}))
	}
	record := HookRecord{
		Adapter: adapter, State: update.State, Event: update.Event, At: atMs,
		PID: pid, Model: update.Model, Effort: update.Effort, Ended: update.Ended, Seq: stamp, Boot: boot,
	}
	sameRun := ok && sameBoot && previous.PID == pid
	if sameRun {
		record = record.withPrompts(previous.Prompts())
		record.Conversation, record.ConversationTranscript, record.ConversationAt = previous.Conversation, previous.ConversationTranscript, previous.ConversationAt
		if update.KeepAsk {
			record.Ask, record.AskID = previous.Ask, previous.AskID
			record.AskCalls, record.Queued = previous.AskCalls, previous.Queued
		}
		record.Calls = nextCalls(previous.Calls, update)
		record.Rest = previous.Rest.after(update, stamp)
		record.Answered = previous.Answered
	} else {
		record.Calls = nextCalls(nil, update)
		record.Rest = TurnRest{}.after(update, stamp)
	}
	if update.Refused {
		record.Refused = refusedOf(previous, sameRun, atMs)
	}
	if update.Prompt {
		mark := PromptMark{At: atMs, Tag: update.PromptTag, Transcript: update.Transcript, ID: update.PromptID, Seq: stamp}
		record = record.withPrompts(append(record.Prompts(), mark))
	}
	if sameRun && askOfCalls(&record, previous, update) {
		// Decided by the calls: another call's event, or the end of the ask's own.
	} else if update.Ask != nil && !holdsAskFor(record, update) {
		// A new occurrence gets an id of its own, also when it asks what the
		// last one asked: an answer names the occurrence it is for.
		record.Ask, record.AskID = withOccurrence(*update.Ask), update.AskID
		record.AskCalls = callsAsked(record.Calls, update)
	}
	record.name(update, atMs)
	return record
}

// name takes the conversation update names, if it names one.
func (r *HookRecord) name(update HookUpdate, atMs int64) {
	switch {
	case update.Conversation == "":
		return
	case update.OnScreen:
		r.ConversationAt = atMs
	case update.Conversation != r.Conversation:
		r.ConversationAt = 0
	}
	r.Conversation, r.ConversationTranscript = update.Conversation, update.ConversationTranscript
}

// refusedOf is the question an Interrupt with reason permission_denied closed:
// the one the record before it held open, when and about what it was reported,
// or else one nobody reported, at the Interrupt's own time (atMs). Measured
// with Claude Code 2.1.351 (2026-12-18): a question drawn on the screen as the
// stop key went in was followed by PreToolUse and then that Interrupt, with no
// PermissionRequest between them.
func refusedOf(previous HookRecord, sameRun bool, atMs int64) *RefusedAsk {
	if !sameRun || previous.State != StateWaiting || previous.Ask == nil {
		return &RefusedAsk{At: atMs}
	}
	refused := RefusedAsk{At: previous.At}
	if previous.Ask.Tool != nil {
		refused.Tool = *previous.Ask.Tool
	}
	return &refused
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

// Remove drops a terminal's record and its note mark, as when its CLI ends, and the
// records left beside it (writeLate).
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
	if late, err := s.latePath(key); err == nil {
		_ = os.RemoveAll(late)
	}
	return nil
}

// RemoveOf is Remove for the end of the CLI pid: the record of another CLI that still
// runs stays, with its note mark. pid is 0 when the hook could not tell its own.
func (s *HookStore) RemoveOf(key string, pid int) error {
	if unlock, err := s.lock(key, hookLockWait); err == nil {
		defer unlock()
	}
	if record, ok := s.Read(key); ok && record.PID > 0 && record.PID != pid && record.Boot == s.currentBoot() {
		if table, ok := Snapshot(); ok {
			if proc, ok := table.Proc(record.PID); ok && !proc.Zombie {
				return nil
			}
		}
	}
	return s.Remove(key)
}

// NoteMark is what a session's CLI was last told about its notes: the unread
// count, when the hook last asked, and when the newest note it has told of
// arrived (Unix milliseconds). A mark written before NewestAt was kept has none.
type NoteMark struct {
	Unread   int   `json:"unread"`
	AskedAt  int64 `json:"askedAt"`
	NewestAt int64 `json:"newestAt,omitempty"`
	// KnownAt is when the question was asked that Unread answers.
	KnownAt int64 `json:"knownAt,omitempty"`
	// ToldAt is when the notes were last told, and Again how many times they were
	// told again (wakeAgain).
	ToldAt int64 `json:"toldAt,omitempty"`
	Again  int   `json:"again,omitempty"`
}

func notePath(record string) string { return strings.TrimSuffix(record, ".json") + noteSuffix }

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
	if json.Unmarshal(data, &mark) != nil || mark.Unread < 0 || mark.NewestAt < 0 || mark.Again < 0 {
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

// latePath is the folder of a terminal's records written past the lock's
// bound, one file per event named by its Stamp.
func (s *HookStore) latePath(key string) (string, error) {
	if _, err := s.path(key); err != nil {
		return "", err
	}
	return filepath.Join(s.Dir, key+lateSuffix), nil
}

// lateSuffix names a terminal's folder of late records.
const lateSuffix = ".late"

// lateMax bounds how many late records a read takes, the latest first. They
// pile up only while a hook holds the lock past the bound, and the next hook
// that takes it folds them into the record.
const lateMax = 32

// writeLate leaves a record written past the lock's bound beside the record,
// never over it: the lock's holder may be writing an older event's record, and
// whichever rename came last would win.
func (s *HookStore) writeLate(key string, record HookRecord) error {
	folder, err := s.latePath(key)
	if err != nil {
		return err
	}
	if err := os.Mkdir(folder, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	if info, err := os.Lstat(folder); err != nil || !info.IsDir() {
		return errors.New("activity late records are not a folder")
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
	return os.Rename(temporary.Name(), filepath.Join(folder, strconv.FormatInt(record.Seq, 10)+".json"))
}

// dropLate removes the late records a write has folded in, by name: one
// written since is newer and stays.
func (s *HookStore) dropLate(key string, names []string) {
	folder, err := s.latePath(key)
	if err != nil || len(names) == 0 {
		return
	}
	for _, name := range names {
		_ = os.Remove(filepath.Join(folder, name))
	}
	_ = os.Remove(folder)
}

// Read is a terminal's record. ok is false when there is none, or none to trust.
//
// It is the record of the latest event, among the record and the ones left
// beside it past the lock's bound (writeLate), holding the prompts of all of
// them that belong to the same run: a record written past the bound may not
// have seen a prompt the lock's holder was adding.
func (s *HookStore) Read(key string) (HookRecord, bool) {
	record, _, ok := s.read(key)
	return record, ok
}

// read is Read, and the names of the late records it took.
func (s *HookStore) read(key string) (HookRecord, []string, bool) {
	file, err := s.path(key)
	if err != nil || s.private() != nil {
		return HookRecord{}, nil, false
	}
	var records []HookRecord
	if record, ok := readRecordFile(file); ok {
		records = append(records, record)
	}
	var names []string
	if folder, err := s.latePath(key); err == nil {
		late, taken := readLate(folder)
		records, names = append(records, late...), taken
	}
	if len(records) == 0 {
		return HookRecord{}, names, false
	}
	for i := range records {
		if records[i].Boot == "" {
			records[i].Boot = s.unmarkedBoot(records[i].At)
		}
	}
	// A record from another boot ranks below every one from this boot: its
	// stamps were read on a clock that started again since.
	boot := s.currentBoot()
	sort.SliceStable(records, func(i, j int) bool {
		if (records[i].Boot == boot) != (records[j].Boot == boot) {
			return records[j].Boot == boot
		}
		return records[i].Seq < records[j].Seq
	})
	latest := records[len(records)-1]
	var run []HookRecord
	for _, record := range records {
		if record.PID == latest.PID && record.Boot == latest.Boot {
			run = append(run, record)
		}
	}
	latest.Rest = latestRest(run)
	return latest.withPrompts(unionPrompts(run)), names, true
}

// readLate is the late records in folder, at most lateMax of the latest, and
// their names.
func readLate(folder string) ([]HookRecord, []string) {
	entries, err := os.ReadDir(folder)
	if err != nil {
		return nil, nil
	}
	type named struct {
		name string
		seq  int64
	}
	var found []named
	for _, entry := range entries {
		seq, err := strconv.ParseInt(strings.TrimSuffix(entry.Name(), ".json"), 10, 64)
		if err == nil && strings.HasSuffix(entry.Name(), ".json") && entry.Type().IsRegular() {
			found = append(found, named{entry.Name(), seq})
		}
	}
	sort.Slice(found, func(i, j int) bool { return found[i].seq > found[j].seq })
	if len(found) > lateMax {
		found = found[:lateMax]
	}
	var records []HookRecord
	var names []string
	for _, entry := range found {
		if record, ok := readRecordFile(filepath.Join(folder, entry.name)); ok {
			records = append(records, record)
			names = append(names, entry.name)
		}
	}
	return records, names
}

// readRecordFile is one record file, when it is one to trust.
func readRecordFile(file string) (HookRecord, bool) {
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

// seenPrefix names the empty file per program whose modification time is when a hook of
// it last ran.
const seenPrefix = "seen-"

// seenEvery is how often MarkSeen writes at most: a hook runs many times a turn.
const seenEvery = time.Minute

// MarkSeen records that a hook of adapter ran. It never fails the hook.
func (s *HookStore) MarkSeen(adapter string, now time.Time) {
	s.touchMark(seenPrefix, adapter, now)
}

// SeenAt is when a hook of adapter last ran here (Unix seconds, to the minute), 0 when
// none has.
func (s *HookStore) SeenAt(adapter string) int64 {
	return s.markAt(seenPrefix, adapter)
}

// detachedPrefix names the empty file per program whose modification time is when a
// hook of it last ran from a process that leads a session of its own with no terminal
// (Detached): a shared daemon whose hooks reach no session (hook_signal.go).
const detachedPrefix = "detached-"

// MarkDetached records that a hook of adapter ran from such a process. It never fails
// the hook.
func (s *HookStore) MarkDetached(adapter string, now time.Time) {
	s.touchMark(detachedPrefix, adapter, now)
}

// DetachedAt is when a hook of adapter last ran from a process in no terminal (Unix
// seconds, to the minute), 0 when none has.
func (s *HookStore) DetachedAt(adapter string) int64 {
	return s.markAt(detachedPrefix, adapter)
}

// touchMark sets the modification time of the empty file prefix+adapter to now, at most
// once a seenEvery.
func (s *HookStore) touchMark(prefix, adapter string, now time.Time) {
	if !validKey(adapter) || s.ensure() != nil {
		return
	}
	path := filepath.Join(s.Dir, prefix+adapter)
	info, err := os.Lstat(path)
	if err == nil && (!info.Mode().IsRegular() || now.Sub(info.ModTime()) < seenEvery && now.After(info.ModTime())) {
		return
	}
	if err != nil {
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return
		}
		_ = file.Close()
	}
	_ = os.Chtimes(path, now, now)
}

// markAt is the modification time of the file prefix+adapter, 0 when there is none.
func (s *HookStore) markAt(prefix, adapter string) int64 {
	if !validKey(adapter) {
		return 0
	}
	info, err := os.Lstat(filepath.Join(s.Dir, prefix+adapter))
	if err != nil || !info.Mode().IsRegular() {
		return 0
	}
	return info.ModTime().Unix()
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
		if strings.HasPrefix(entry.Name(), seenPrefix) {
			continue // not a terminal's: that a hook ran once stays true
		}
		info, err := entry.Info()
		if err != nil || now.Sub(info.ModTime()) <= 24*time.Hour {
			continue
		}
		if entry.IsDir() && strings.HasSuffix(entry.Name(), lateSuffix) {
			_ = os.RemoveAll(filepath.Join(s.Dir, entry.Name()))
			continue
		}
		_ = os.Remove(filepath.Join(s.Dir, entry.Name()))
	}
}

// hookStates are the states a record may carry.
var hookStates = map[string]bool{StateIdle: true, StateBusy: true, StateWaiting: true}

// newAskOccurrence is a random id for one ask: 72 bits, URL-safe.
func newAskOccurrence() string {
	var raw [9]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return base64.RawURLEncoding.EncodeToString(raw[:])
}
