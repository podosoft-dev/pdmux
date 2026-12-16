package activity

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// A session's tool record: what its AI CLI's hooks say the CLI's tools did,
// and where the agent wrote a prompt into it. A session check reads it
// (internal/check) and answers verdicts only; nothing in it leaves the host.
//
// ⚠ EVIDENCE, NOT A BOUNDARY. The hook is a command anyone in the session can
// run, with a payload of their choosing. The record says what a session that
// means well did; it cannot say what a session that wants to cheat did.
//
// It sits beside the activity records, in the directory only this user can
// open (DefaultHookDir), as `<key>.tools`: one JSON object per line, in the
// order they were written. The order is the only clock a check compares: the
// agent and the hook run on the same host, but "after the prompt" and "after
// the last change" are read as "later in the file", never by comparing times.
// The times bound the record (ToolRecordMaxAge) and nothing else.

// Tool record line kinds.
const (
	// LineMark is a prompt the agent wrote into the session, named by its
	// dispatch's commandId (Dispatch) and the AI profile it went to (Profile).
	LineMark = "m"
	// LineHook says the CLI's hook ran (a prompt was submitted, a CLI started):
	// a hook is installed even if no tool ran since.
	LineHook = "h"
	// LineStart is a tool call the CLI is about to make.
	LineStart = "s"
	// LineEnd is how a tool call ended; Failed when it did not succeed.
	LineEnd = "e"
)

// ToolLine is one line of a tool record.
type ToolLine struct {
	Kind string `json:"k"`
	// At is Unix milliseconds on this host.
	At       int64  `json:"t"`
	Dispatch string `json:"d,omitempty"`
	Profile  string `json:"p,omitempty"`
	// ID is the CLI's id for a tool call, which pairs its start and end.
	ID   string `json:"id,omitempty"`
	Tool string `json:"tool,omitempty"`
	// Command is a shell call's command line, cut to ToolCommandMax code points.
	// ⚠ IT CAN HOLD SECRETS: it lives only in this user-only file, never in a
	// log or a frame.
	Command string `json:"cmd,omitempty"`
	// Input is what is kept of any other tool's input; nil on a line of a hook
	// that kept none (before agent 0.1.51), which is not an input without fields.
	Input *ToolInput `json:"in,omitempty"`
	// Path is the file a change tool (ChangeTools) wrote.
	Path   string `json:"path,omitempty"`
	Failed bool   `json:"fail,omitempty"`
}

// The record's bounds, from the contract.
const (
	ToolRecordMaxCalls = protocol.SessionCheckLimitsCalls
	ToolRecordMaxAge   = time.Duration(protocol.SessionCheckLimitsHours) * time.Hour
	ToolCommandMax     = protocol.SessionCheckLimitsCommand
)

const (
	toolPathMax = 1024
	toolIDMax   = 128
	toolNameMax = 64
	// toolRecordCompactAt is the size past which an append also drops what the
	// bounds no longer keep; below it, lines past the bounds are only ignored.
	toolRecordCompactAt = 2 << 20
	// toolRecordReadMax is the most a reader takes: 500 calls of the longest
	// command line, escaped, fit several times over.
	toolRecordReadMax = 16 << 20
)

// ChangeTools are the tools that write a file, for "after the last change".
// A file a shell command writes is not seen.
var ChangeTools = map[string]bool{"Write": true, "Edit": true, "MultiEdit": true, "NotebookEdit": true}

// ErrRecordUnreadable says a record exists and cannot be read: too large, not
// a regular file, or in a directory somebody else can open.
var ErrRecordUnreadable = errors.New("tool record unreadable")

// ToolRecord keeps the tool records of the terminals in Dir.
type ToolRecord struct {
	Dir string
}

func (r ToolRecord) path(key string) (string, error) {
	if r.Dir == "" {
		return "", ErrRecordUnreadable
	}
	if !strings.HasPrefix(key, "n-") && !strings.HasPrefix(key, "t-") || !validKey(key) {
		return "", errors.New("invalid activity key")
	}
	return filepath.Join(r.Dir, key+".tools"), nil
}

// Mark records that the agent is about to write the prompt of the dispatch id
// into the terminal key, for the AI profile in front of it ("" when none).
func (r ToolRecord) Mark(key, dispatch, profile string, at time.Time) error {
	return r.Append(key, ToolLine{Kind: LineMark, At: at.UnixMilli(), Dispatch: dispatch, Profile: keepRunes(profile, toolNameMax)}, at)
}

// Append adds one line to the terminal's record, under the record's lock, and
// drops what the bounds no longer keep once the file is large or its first
// line is past ToolRecordMaxAge.
//
// ⚠ THE LOCK IS WAITED ON FOR hookLockWait AT MOST, as the hook record's is:
// the hook runs under the CLI's 3 s timeout, and a lock another process keeps
// must not hold the CLI. Past the wait the line is appended unlocked and the
// file is not compacted (a compaction rewrites it, which only the lock makes
// safe).
//
// ⚠ A LINE IS NEVER LOST WITHOUT AN ERROR. The lock's holder may be compacting
// while the line goes in unlocked: it reads the record, and then replaces it.
// A line in the old file before the holder looks again after the replace is
// carried into the new file (replaceLocked); one written later is in a file
// nobody opens any more, and Append says so (ErrRecordReplaced) rather than
// answering as if it were kept. Measured 2026-12-14: a holder that read, waited
// 1.3 s and compacted took the line with it, and Append answered nil.
func (r ToolRecord) Append(key string, line ToolLine, now time.Time) error {
	file, err := r.path(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(r.Dir, 0o700); err != nil {
		return err
	}
	if err := privateDir(r.Dir); err != nil {
		return err
	}
	encoded, err := json.Marshal(line)
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	handle, unlock, locked, err := lockRecordWithin(file, hookLockWait)
	if err != nil {
		return err
	}
	defer unlock()
	if !locked {
		return appendUnlocked(handle, file, encoded)
	}
	info, err := handle.Stat()
	if err != nil {
		return err
	}
	if info.Size() > toolRecordCompactAt || stale(handle, now) {
		lines, end, err := readWholeLines(handle, info.Size())
		if err == nil {
			kept := compact(append(lines, line), now)
			return replaceLocked(r.Dir, file, handle, end, kept)
		}
	}
	if _, err := handle.Seek(0, io.SeekEnd); err != nil {
		return err
	}
	_, err = handle.Write(encoded)
	return err
}

// Read is the terminal's record within its bounds, oldest first. A terminal
// with no record has an empty one.
func (r ToolRecord) Read(key string, now time.Time) ([]ToolLine, error) {
	file, err := r.path(key)
	if err != nil {
		return nil, ErrRecordUnreadable
	}
	if err := privateDir(r.Dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, ErrRecordUnreadable
	}
	handle, unlock, err := lockRecord(file)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, ErrRecordUnreadable
	}
	defer unlock()
	info, err := handle.Stat()
	if err != nil || info.Size() > toolRecordReadMax {
		return nil, ErrRecordUnreadable
	}
	lines, err := readLines(handle, info.Size())
	if err != nil {
		return nil, ErrRecordUnreadable
	}
	return Bound(lines, now), nil
}

// Remove drops a terminal's record, as when the terminal is gone.
func (r ToolRecord) Remove(key string) error {
	file, err := r.path(key)
	if err != nil {
		return err
	}
	if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// Prune removes the records nobody has written for ToolRecordMaxAge: every
// line in them is past the bounds, whether or not their terminal still exists.
func (r ToolRecord) Prune(now time.Time) {
	if privateDir(r.Dir) != nil {
		return
	}
	entries, err := os.ReadDir(r.Dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".tools") {
			continue
		}
		info, err := entry.Info()
		if err == nil && now.Sub(info.ModTime()) > ToolRecordMaxAge {
			_ = os.Remove(filepath.Join(r.Dir, entry.Name()))
		}
	}
}

// Bound is the part of a record its bounds keep: the lines after the last one
// older than ToolRecordMaxAge, and of those, the ones from the
// ToolRecordMaxCalls-th newest call on. It keeps a tail, never a selection, so
// a prompt that is kept has every line after it.
func Bound(lines []ToolLine, now time.Time) []ToolLine {
	cutoff := now.Add(-ToolRecordMaxAge).UnixMilli()
	from := 0
	for i, line := range lines {
		if line.At < cutoff {
			from = i + 1
		}
	}
	calls := 0
	for i := len(lines) - 1; i >= from; i-- {
		if isCall(lines[i]) {
			calls++
			if calls > ToolRecordMaxCalls {
				from = i + 1
				break
			}
		}
	}
	return lines[from:]
}

// isCall is whether a line stands for a call of its own: a start, or an end
// that names no call to pair with.
func isCall(line ToolLine) bool {
	return line.Kind == LineStart || line.Kind == LineEnd && line.ID == ""
}

// compact is Bound, less the hook lines a check never needs: one after each
// prompt says a hook ran, and a call says it as well.
func compact(lines []ToolLine, now time.Time) []ToolLine {
	bounded := Bound(lines, now)
	kept := make([]ToolLine, 0, len(bounded))
	heard := false
	for _, line := range bounded {
		switch line.Kind {
		case LineMark:
			heard = false
		case LineHook:
			if heard {
				continue
			}
			heard = true
		default:
			heard = true
		}
		kept = append(kept, line)
	}
	return kept
}

// stale is whether the record's first line is past ToolRecordMaxAge.
func stale(handle *os.File, now time.Time) bool {
	head := make([]byte, 4096)
	n, _ := handle.ReadAt(head, 0)
	first, _, _ := bytes.Cut(head[:n], []byte{'\n'})
	var line ToolLine
	if json.Unmarshal(first, &line) != nil {
		return n > 0
	}
	return line.At < now.Add(-ToolRecordMaxAge).UnixMilli()
}

// readLines reads a record, skipping lines it cannot read: a hook killed in
// the middle of a write leaves half a line, and the lines after it still count.
func readLines(handle *os.File, size int64) ([]ToolLine, error) {
	lines, _, err := readWholeLines(handle, size)
	return lines, err
}

// readWholeLines is readLines, and where the last whole line it read ends: a
// line still being written past that point is not counted as read.
func readWholeLines(handle *os.File, size int64) ([]ToolLine, int64, error) {
	if _, err := handle.Seek(0, io.SeekStart); err != nil {
		return nil, 0, err
	}
	scanner := bufio.NewScanner(io.LimitReader(handle, size))
	scanner.Buffer(make([]byte, 0, 64<<10), toolRecordReadMax)
	var lines []ToolLine
	var end int64
	for scanner.Scan() {
		if end+int64(len(scanner.Bytes())) < size {
			end += int64(len(scanner.Bytes())) + 1
		}
		var line ToolLine
		if json.Unmarshal(scanner.Bytes(), &line) != nil || line.Kind == "" {
			continue
		}
		lines = append(lines, line)
	}
	return lines, end, scanner.Err()
}

// ErrRecordReplaced says a line went into a record after a compaction replaced
// it: the line is in a file nobody reads, and the caller learns it was lost.
var ErrRecordReplaced = errors.New("tool record replaced while a line was appended without its lock")

// appendUnlocked appends a line to the file opened without the lock, and is
// nil only when that file is still the record afterwards. A compaction that
// replaces it later carries the line over (replaceLocked); one that replaced
// it before may have missed it.
func appendUnlocked(handle *os.File, file string, encoded []byte) error {
	if _, err := handle.Write(encoded); err != nil {
		return err
	}
	written, errWritten := handle.Stat()
	current, errCurrent := os.Lstat(file)
	if errWritten != nil || errCurrent != nil || !os.SameFile(written, current) {
		return ErrRecordReplaced
	}
	return nil
}

// replaceLocked replaces the record whose lock the caller holds (old, read up
// to end) with lines, atomically: a reader sees the old file or the new one.
// A writer that waited on the old lock sees the file it locked is no longer
// the record (lockRecord) and opens the new one.
//
// After the replace it carries over every whole line appended to the old file
// past end: a writer that gave up on the lock appends without it, and its line
// must not leave with the old file. The new file is locked until then, and the
// lines go in through an append-only handle, so a writer appending to the new
// file meanwhile is not written over.
func replaceLocked(dir, file string, old *os.File, end int64, lines []ToolLine) error {
	temporary, err := os.CreateTemp(dir, ".tools-*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	writer := bufio.NewWriter(temporary)
	for _, line := range lines {
		encoded, err := json.Marshal(line)
		if err != nil {
			temporary.Close()
			return err
		}
		writer.Write(encoded)
		writer.WriteByte('\n')
	}
	if err := writer.Flush(); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	carry, err := os.OpenFile(temporary.Name(), os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		return err
	}
	defer carry.Close()
	unlock, err := lockHeld(carry)
	if err != nil {
		return err
	}
	defer unlock()
	if err := os.Rename(temporary.Name(), file); err != nil {
		return err
	}
	late, err := wholeLinesFrom(old, end)
	if err != nil || len(late) == 0 {
		return err
	}
	_, err = carry.Write(late)
	return err
}

// wholeLinesFrom is what follows offset in a file, up to its last newline.
func wholeLinesFrom(handle *os.File, offset int64) ([]byte, error) {
	info, err := handle.Stat()
	if err != nil || info.Size() <= offset {
		return nil, err
	}
	if info.Size()-offset > toolRecordReadMax {
		return nil, ErrRecordUnreadable
	}
	data := make([]byte, info.Size()-offset)
	n, err := handle.ReadAt(data, offset)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	data = data[:n]
	if last := bytes.LastIndexByte(data, '\n'); last >= 0 {
		return data[:last+1], nil
	}
	return nil, nil
}

// keepRunes keeps at most limit code points of text.
func keepRunes(text string, limit int) string {
	count := 0
	for i := range text {
		if count == limit {
			return text[:i]
		}
		count++
	}
	return text
}
