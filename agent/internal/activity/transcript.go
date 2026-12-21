package activity

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// A prompt whose text does not start with a tag Claude Code is known to submit
// itself (automaticPrompt) may still be one: a scheduled task or a wake-up
// submits its stored text as written. The CLI's transcript says which. Its
// row for the prompt (Claude Code 2.1.346, read 2026-12-14) is the one whose
// `promptId` is the hook payload's `prompt_id` and that carries `promptSource`:
// `typed` for a person, `system` for a prompt the CLI submitted (a background
// task's notice, a message from another session, a scheduled task, a wake-up).
// Tool results of the same turn carry the same `promptId` and no
// `promptSource`.
//
// ⚠ THE ROW IS WRITTEN AFTER THE HOOK RETURNS, SO THE HOOK CANNOT READ IT. In
// 49 of 49 prompt hooks the row was not in the file when the hook started, a
// hook that polled for 2 s never saw it, and a hook that returned at once saw it
// 68 to 292 ms later (2.1.346, 2026-12-14). So the hook stores where to look
// (HookRecord.Transcript, PromptID) and the agent reads the row at a pass.
//
// Nothing read from a transcript leaves this file but the verdict and the
// origin word: never the prompt's text, never logged.

const (
	// transcriptTail is how much of a transcript's end is read for a row.
	transcriptTail = 64 << 10
	// rowWait is how long after its hook a prompt's verdict waits for its row:
	// a person's prompt is not reported before its row is read, or this long.
	rowWait = time.Second
	// rowReadLimit bounds one read of a transcript.
	rowReadLimit = 200 * time.Millisecond
)

// The prompt sources a row may say, as the CLI writes them.
const (
	rowTyped  = "typed"
	rowSystem = "system"
)

// originWord is what an origin may be to leave the host: a word.
var originWord = regexp.MustCompile(`^[a-z][a-z_-]{0,39}$`)

// rowState is where reading a prompt's row stands.
type rowState int

const (
	// rowPending: not there yet, and rowWait has not passed.
	rowPending rowState = iota
	// rowRead: found; origin is its promptSource when that is a word.
	rowRead
	// rowAbsent: not there in time, unreadable, or refused. The tag rule alone
	// decides, as before rows were read.
	rowAbsent
)

type rowVerdict struct {
	state  rowState
	origin string
}

// person is whether the prompt counts as a person's: anything but a row that
// says the CLI submitted it.
func (v rowVerdict) person() bool { return !(v.state == rowRead && v.origin == rowSystem) }

// TranscriptRoots are the folders Claude Code keeps its transcripts in, for the
// home directory and the environment this agent runs with: `projects` under
// CLAUDE_CONFIG_DIR when it is set, and under ~/.claude. A record that names a
// file outside them is refused: the record is a file anyone running as this
// user can write, and it must not make the agent read an arbitrary file.
func TranscriptRoots() []string {
	var roots []string
	if dir := os.Getenv("CLAUDE_CONFIG_DIR"); filepath.IsAbs(dir) {
		roots = append(roots, filepath.Join(dir, "projects"))
	}
	if home, err := os.UserHomeDir(); err == nil && filepath.IsAbs(home) {
		roots = append(roots, filepath.Join(home, ".claude", "projects"))
	}
	return roots
}

// transcriptReader reads prompt rows for an observer, one read at a time: a
// read stuck on a filesystem that does not answer (a network home that hung) is
// not joined by another, and the passes go on without it.
type transcriptReader struct {
	busy atomic.Bool
	// uid is the user a transcript must belong to: the agent's own.
	uid int
	// step, set only by tests, runs at each step of a read with the path it
	// reached: "resolving" before the path is resolved, "resolved" once the
	// real path is known, "measured" once the file's size is.
	step func(step, path string)
}

func newTranscriptReader() *transcriptReader { return &transcriptReader{uid: os.Getuid()} }

// readPromptRow reads with a reader of its own.
func readPromptRow(path, id string, roots []string) (origin string, found, ok bool) {
	return newTranscriptReader().read(path, id, roots)
}

// read reads the row of the prompt id in the transcript at path. found is false
// when the row is not there (yet), and when the file is not there yet either:
// the CLI writes both after the hook. ok is false when the file is refused or
// cannot be read in time, which no waiting changes.
//
// ⚠ ONE DEADLINE COVERS THE WHOLE READ: resolving the path, opening, the stat
// calls and the read. Any of them can hang on a network home. While a read is
// still out the next one does not start and says "not yet": the prompt then
// waits out its rowWait and the tag rule decides.
func (r *transcriptReader) read(path, id string, roots []string) (origin string, found, ok bool) {
	data, ok := r.tail(path, roots)
	if !ok {
		return "", false, false
	}
	origin, found = findPromptRow(data, id)
	return origin, found, true
}

// tail applies the same path, size and time limits to prompt and tool result rows.
func (r *transcriptReader) tail(path string, roots []string) ([]byte, bool) {
	if !filepath.IsAbs(path) || filepath.Ext(path) != ".jsonl" {
		return nil, false
	}
	if !r.busy.CompareAndSwap(false, true) {
		return nil, true
	}
	type result struct {
		data []byte
		ok   bool
	}
	done := make(chan result, 1)
	go func() {
		data, ok := r.loadTail(path, roots)
		// Free before the answer is given: the next read may start the moment
		// it is.
		r.busy.Store(false)
		done <- result{data, ok}
	}()
	select {
	case got := <-done:
		return got.data, got.ok
	case <-time.After(rowReadLimit):
		return nil, false
	}
}

func (r *transcriptReader) at(step, path string) {
	if r.step != nil {
		r.step(step, path)
	}
}

func (r *transcriptReader) loadTail(path string, roots []string) ([]byte, bool) {
	r.at("resolving", path)
	real, err := filepath.EvalSymlinks(path)
	if errors.Is(err, fs.ErrNotExist) {
		// Not written yet, as long as it would be written where the roots are.
		return nil, inside(missingPath(path), roots)
	}
	if err != nil || !inside(real, roots) {
		return nil, false
	}
	r.at("resolved", real)
	file, ok := r.open(real)
	if !ok {
		return nil, false
	}
	defer file.Close()
	return r.readTail(file, real)
}

// missingPath is path with its longest existing parent resolved: where the file
// will be once it is written.
func missingPath(path string) string {
	rest := ""
	for dir := filepath.Clean(path); ; {
		parent := filepath.Dir(dir)
		rest = filepath.Join(filepath.Base(dir), rest)
		if parent == dir {
			return path
		}
		if real, err := filepath.EvalSymlinks(parent); err == nil {
			return filepath.Join(real, rest)
		}
		dir = parent
	}
}

// open opens the transcript at its real path without blocking: a regular file
// of the agent's own user, the same file the path names after the open (a link
// put there since the path was resolved is refused).
func (r *transcriptReader) open(real string) (*os.File, bool) {
	file, err := os.OpenFile(real, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, false
	}
	opened, err := file.Stat()
	named, errNamed := os.Lstat(real)
	if err != nil || errNamed != nil || !opened.Mode().IsRegular() || !os.SameFile(opened, named) || !ownedBy(opened, r.uid) {
		file.Close()
		return nil, false
	}
	return file, true
}

// openTranscript opens a transcript the roots hold, without blocking: a
// regular `.jsonl` file whose real path is inside one of them.
func openTranscript(path string, roots []string) (*os.File, bool) {
	if !filepath.IsAbs(path) || filepath.Ext(path) != ".jsonl" {
		return nil, false
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil || !inside(real, roots) {
		return nil, false
	}
	return newTranscriptReader().open(real)
}

// inside is whether real lies below one of roots, each taken as its real path.
func inside(real string, roots []string) bool {
	for _, root := range roots {
		resolved, err := filepath.EvalSymlinks(root)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(resolved, real)
		if err == nil && rel != "." && !filepath.IsAbs(rel) && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

// readTail reads the last transcriptTail bytes, less a first line cut short. It
// reads one byte more, the one before the tail, to know whether the tail starts
// a line: a newline there means the first line is whole. A row longer than the
// tail is never whole in it, and its prompt falls back to the tag rule.
func (r *transcriptReader) readTail(file *os.File, real string) ([]byte, bool) {
	info, err := file.Stat()
	if err != nil {
		return nil, false
	}
	r.at("measured", real)
	offset := max(info.Size()-transcriptTail, 0)
	from := max(offset-1, 0)
	if _, err := file.Seek(from, io.SeekStart); err != nil {
		return nil, false
	}
	// Bounded by the size measured: a file that grows meanwhile is not read on.
	data, err := io.ReadAll(io.LimitReader(file, info.Size()-from))
	if err != nil {
		return nil, false
	}
	if offset > 0 {
		if cut := bytes.IndexByte(data, '\n'); cut >= 0 {
			data = data[cut+1:]
		} else {
			data = nil
		}
	}
	return data, true
}

// findPromptRow finds the prompt's own row: the user row with the prompt id that
// says who submitted it (`promptSource`) and holds the prompt as text. In the
// transcripts read (Claude Code 2.1.346, 2026-12-14: 104 prompts in four
// conversations) the rows that share a prompt's id are its tool results (with
// `toolUseResult`, content a list, no `promptSource`) and a meta row before a
// message from another session (`isMeta`, no `promptSource`); no prompt had two
// rows with a `promptSource`. Should one have them, the first written decides.
func findPromptRow(data []byte, id string) (origin string, found bool) {
	needle := []byte(id)
	for len(data) > 0 {
		line := data
		if cut := bytes.IndexByte(data, '\n'); cut >= 0 {
			line, data = data[:cut], data[cut+1:]
		} else {
			data = nil
		}
		if !bytes.Contains(line, needle) {
			continue
		}
		var row struct {
			Type          string          `json:"type"`
			PromptID      string          `json:"promptId"`
			PromptSource  json.RawMessage `json:"promptSource"`
			ToolUseResult json.RawMessage `json:"toolUseResult"`
			Message       struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &row) != nil || row.Type != "user" || row.PromptID != id || row.PromptSource == nil ||
			row.ToolUseResult != nil || !jsonString(row.Message.Content) {
			continue
		}
		var source string
		if json.Unmarshal(row.PromptSource, &source) != nil || !originWord.MatchString(source) {
			return "", true
		}
		return source, true
	}
	return "", false
}

// PlanFeedback binds the open plan to its tool call before Enter. Stop clears that
// association. Claude Code 2.1.353 reports approval in PostToolUse but sends no
// result hook for revisions. Its transcript has the tool_result in both cases.
func (o *Observer) PlanFeedback(key, id, text string) func() (same, known bool) {
	if o.hooks == nil || key == "" || id == "" {
		return nil
	}
	record, ok := o.hooks.Read(key)
	if !ok || record.Adapter != "claude" || record.Ask == nil || record.Ask.Kind != AskPlan ||
		record.Ask.ID == nil || *record.Ask.ID != id || record.AskID == "" ||
		record.Conversation == "" || record.ConversationTranscript == "" {
		return nil
	}
	path, session, call := record.ConversationTranscript, record.Conversation, record.AskID
	return func() (bool, bool) {
		data, _ := o.reader.tail(path, o.roots)
		return planResult(data, session, call, text)
	}
}

// planResult requires the entire feedback for this call. An approval can send
// the same text as a separate prompt, and API request rows repeat old results.
func planResult(data []byte, session, call, text string) (same, known bool) {
	const rejection = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n"
	for line := range bytes.SplitSeq(data, []byte{'\n'}) {
		if !bytes.Contains(line, []byte(call)) {
			continue
		}
		var row struct {
			Type        string `json:"type"`
			SessionID   string `json:"sessionId"`
			IsSidechain bool   `json:"isSidechain"`
			Message     struct {
				Role    string `json:"role"`
				Content []struct {
					Type    string `json:"type"`
					Call    string `json:"tool_use_id"`
					IsError bool   `json:"is_error"`
					Content string `json:"content"`
				} `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &row) != nil || row.Type != "user" || row.IsSidechain ||
			row.SessionID != session || row.Message.Role != "user" {
			continue
		}
		for _, part := range row.Message.Content {
			if part.Type == "tool_result" && part.Call == call {
				return part.IsError && part.Content == rejection+text, true
			}
		}
	}
	return false, false
}

// jsonString is whether raw is a JSON string.
func jsonString(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && trimmed[0] == '"'
}

// reportableTranscript is whether a conversation's transcript path may be
// reported. A program the CLI runs can run the CLI's hook command itself, with
// a payload naming any path; the path then reaches whoever reads the run. So
// the path goes out only when it has the shape conversationTranscriptOf asks
// for and names, as it is now, a file where Claude Code keeps transcripts
// (roots, as the prompt reader confines itself):
//   - its folder, every link in it resolved, lies inside a root;
//   - the file is opened there without following a link (singleFile), and is a
//     regular file of the agent's own user with exactly one link: a hard link
//     inside the roots to a file elsewhere has two;
//   - after the open, with the file still open, the folder still resolves to
//     the same place and the name still names the file opened, as a regular
//     file (sameRegular).
//
// A file the CLI has not written yet is not reported: the id goes out alone
// until it is there. Nothing is remembered between reports: a file swapped for
// a link after one report is refused at the next.
// transcriptOpened, when set (by a test only), runs between the open and the
// checks after it, where a swap would land.
var transcriptOpened func(named string)

func reportableTranscript(path string, roots []string, uid int) bool {
	if conversationTranscriptOf(path) != path {
		return false
	}
	folder := filepath.Dir(path)
	real, err := filepath.EvalSymlinks(folder)
	if err != nil || !inside(real, roots) {
		return false
	}
	named := filepath.Join(real, filepath.Base(path))
	file, opened, ok := singleFile(named, uid)
	if !ok {
		return false
	}
	// ⚠ OPEN UNTIL THE NAME IS READ AGAIN. Closed earlier, the file's inode
	// could be freed and given to a link put at the name in between (measured in
	// review on ext4: the same number twice), and the link then read as the
	// file opened.
	defer file.Close()
	if transcriptOpened != nil {
		transcriptOpened(named)
	}
	again, err := filepath.EvalSymlinks(folder)
	if err != nil || again != real {
		return false
	}
	now, err := os.Lstat(named)
	return err == nil && sameRegular(opened, now)
}

// sameRegular is whether now, read at the name after the checks, is the regular
// file opened: a link that took its inode number is not.
func sameRegular(opened, now os.FileInfo) bool {
	return now.Mode().IsRegular() && sameFile(opened, now)
}

// sameFile is os.SameFile; a test stands in a file system that gave the
// inode number to a link.
var sameFile = os.SameFile

// transcriptChecks runs reportableTranscript for a pass, one check at a time
// and within rowReadLimit, as a prompt's row is read: a home on a filesystem
// that stopped answering holds no pass. A path not checked in time goes out
// without its path. Nothing is remembered: every report checks again.
type transcriptChecks struct {
	uid  int
	busy atomic.Bool
}

func newTranscriptChecks() *transcriptChecks {
	return &transcriptChecks{uid: os.Getuid()}
}

// reportable is reportableTranscript, bounded in time.
func (c *transcriptChecks) reportable(path string, roots []string) bool {
	if !c.busy.CompareAndSwap(false, true) {
		return false
	}
	done := make(chan bool, 1)
	go func() {
		ok := reportableTranscript(path, roots, c.uid)
		c.busy.Store(false)
		done <- ok
	}()
	select {
	case ok := <-done:
		return ok
	case <-time.After(rowReadLimit):
		return false
	}
}
