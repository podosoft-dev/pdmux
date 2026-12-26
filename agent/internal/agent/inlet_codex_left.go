package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// codexLeftFile keeps, in the state directory, the prompts that may still wait in a queue of
// Codex: written before one is added, taken out when it is known what became of it.
//
// ⚠ A TEXT NOBODY ANSWERS FOR MUST NOT STAY THERE. Codex would run it hours later, when the
// person has long said it another way. So what an agent left behind (Codex gave no answer, or
// the agent ended in between) is looked for by the id it was added with, and removed.
//
// ⚠ NEVER THE TEXT, as in inletFile.
const codexLeftFile = "inlet-codex.json"

const (
	codexSweepFirst = 2 * time.Second
	codexSweepMost  = 5 * time.Minute
	codexSweepRun   = 20 * time.Second
	// codexLate is how long after it was added a prompt that is in no queue may still come up
	// in one: a Codex that could not be ended may be at it yet.
	codexLate = time.Minute
)

// codexGiven is one prompt that may be in the queue of a thread. From is where the thread's
// transcript ended before it was added.
type codexGiven struct {
	At         int64  `json:"at"`
	Program    string `json:"program"`
	Home       string `json:"home"`
	Thread     string `json:"thread"`
	Transcript string `json:"transcript,omitempty"`
	From       int64  `json:"from,omitempty"`
}

func (g codexGiven) way() codexWay {
	program := g.Program
	if !sys.IsProgram(program) {
		// Codex was updated since; any of its programs reaches the queue in that home.
		program = sys.ResolveBinary("codex", "")
	}
	return codexWay{program: program, home: g.Home, thread: g.Thread, transcript: g.Transcript}
}

type codexLeft struct {
	mu sync.Mutex
	// path is the file, "" for one kept in memory only.
	path   string
	loaded bool
	given  map[string]codexGiven
	// busy are the prompts somebody is finding out about now.
	busy map[string]bool
	// kick wakes the sweep.
	kick chan struct{}
	// settle records in the ledger what became of a prompt.
	settle func(id string, taken bool) error
	// first is codexSweepFirst; a test shortens it.
	first time.Duration
}

func (l *codexLeft) load() error {
	if l.loaded {
		return nil
	}
	given := map[string]codexGiven{}
	if l.path != "" {
		data, err := os.ReadFile(l.path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		// What is no JSON names nothing to look for. The ledger still says that its prompts
		// went, so none goes twice.
		if err == nil && json.Unmarshal(data, &given) != nil || given == nil {
			given = map[string]codexGiven{}
		}
	}
	l.given, l.loaded = given, true
	return nil
}

func (l *codexLeft) change(fn func(map[string]codexGiven)) error {
	if err := l.load(); err != nil {
		return err
	}
	next := make(map[string]codexGiven, len(l.given)+1)
	for id, given := range l.given {
		next[id] = given
	}
	fn(next)
	if l.path != "" {
		data, err := json.Marshal(next)
		if err != nil {
			return err
		}
		if err := state.WriteFilePrivate(l.path, data); err != nil {
			return err
		}
	}
	l.given = next
	return nil
}

func (l *codexLeft) hold(id string) {
	if l.busy == nil {
		l.busy = map[string]bool{}
	}
	l.busy[id] = true
}

// add records that prompt id goes into a queue now, and holds it until release.
func (l *codexLeft) add(id string, given codexGiven) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.change(func(all map[string]codexGiven) { all[id] = given }); err != nil {
		return err
	}
	l.hold(id)
	return nil
}

// drop forgets prompt id: it is in no queue any more.
func (l *codexLeft) drop(id string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, known := l.given[id]; !known {
		return nil
	}
	return l.change(func(all map[string]codexGiven) { delete(all, id) })
}

// claim holds prompt id for the caller. known is that it may be in a queue, ok that nobody else
// holds it.
func (l *codexLeft) claim(id string) (given codexGiven, known, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.load() != nil {
		return codexGiven{}, false, false
	}
	given, known = l.given[id]
	if !known || l.busy[id] {
		return given, known, false
	}
	l.hold(id)
	return given, true, true
}

func (l *codexLeft) release(id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.busy, id)
}

func (l *codexLeft) ids() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	_ = l.load()
	ids := make([]string, 0, len(l.given))
	for id := range l.given {
		ids = append(ids, id)
	}
	return ids
}

// keepLeft says where the prompts that may still be queued are kept, and who is told what
// became of one that nobody waits for.
func (c *codexInlets) keepLeft(path string, settle func(id string, taken bool) error) {
	c.left.path, c.left.settle = path, settle
	c.left.kick = make(chan struct{}, 1)
}

// sweepLeft takes what an earlier try left in a queue out of it, until ctx ends: first what a
// run of the agent before this one left.
func (c *codexInlets) sweepLeft(ctx context.Context) {
	if c.left.kick == nil {
		return
	}
	first := c.left.first
	if first <= 0 {
		first = codexSweepFirst
	}
	pause := first
	for {
		for _, id := range c.left.ids() {
			if ctx.Err() == nil {
				c.settleLeft(ctx, id)
			}
		}
		var again <-chan time.Time
		if len(c.left.ids()) > 0 {
			again = time.After(pause)
			pause = min(2*pause, codexSweepMost)
		}
		select {
		case <-ctx.Done():
			return
		case <-c.left.kick:
			pause = first
		case <-again:
		}
	}
}

// settleLeft finds out what became of prompt id when an earlier try left that open, and writes
// it into the ledger: the next look there says whether it may be handed over again.
func (c *codexInlets) settleLeft(ctx context.Context, id string) {
	given, known, ok := c.left.claim(id)
	for known && !ok {
		select {
		case <-ctx.Done():
			return
		case <-time.After(50 * time.Millisecond):
		}
		given, known, ok = c.left.claim(id)
	}
	if !ok {
		return
	}
	defer c.left.release(id)
	age := time.Since(time.UnixMilli(given.At))
	ctx, cancel := context.WithTimeout(ctx, codexSweepRun)
	defer cancel()
	outcome, absent := c.recover(ctx, given.way(), id, given.From)
	switch {
	case outcome != local.InletUnsure:
		if c.left.settle != nil && c.left.settle(id, outcome == local.InletTaken) != nil {
			return
		}
	case absent && age > codexLate, age > inletKeep:
	default:
		return
	}
	_ = c.left.drop(id)
}

// recover finds out what became of prompt id when Codex did not answer, and takes it out of the
// thread's queue if it is still there. absent is that it is in no queue and not known as taken.
func (c *codexInlets) recover(ctx context.Context, way codexWay, id string, from int64) (outcome string, absent bool) {
	server, stop, err := startCodexServer(way)
	if err != nil {
		return local.InletUnsure, false
	}
	defer func() { stop(ctx, err == nil) }()
	if err = server.hello(ctx); err != nil {
		return local.InletUnsure, false
	}
	queued, err := server.find(ctx, way.thread, func(row codexQueued) bool { return row.ClientID == id })
	if err != nil {
		return local.InletUnsure, false
	}
	if queued != "" {
		var deleted bool
		if deleted, err = server.remove(ctx, way.thread, queued); err != nil {
			return local.InletUnsure, false
		}
		if deleted {
			return local.InletLater, false
		}
		// There, and gone before it could be removed.
		return local.InletTaken, false
	}
	// Taken, removed or never added. The transcript names what was taken, a moment later.
	for try := 0; ; try++ {
		if codexTook(way.transcript, from, id) {
			return local.InletTaken, false
		}
		if try == 4 || ctx.Err() != nil {
			return local.InletUnsure, true
		}
		select {
		case <-ctx.Done():
		case <-time.After(codexListEvery):
		}
	}
}

// codexTook is whether transcript names, after its first from bytes, the prompt added with id
// (0.180.0: "client_id" of the user's message).
func codexTook(transcript string, from int64, id string) bool {
	name, err := json.Marshal(id)
	if err != nil || !filepath.IsAbs(transcript) {
		return false
	}
	file, err := os.Open(transcript)
	if err != nil {
		return false
	}
	defer file.Close()
	if _, err := file.Seek(from, io.SeekStart); err != nil {
		return false
	}
	// In a text the quotes would stand behind a backslash.
	mark := append([]byte(`"client_id":`), name...)
	piece := make([]byte, 64<<10)
	var seen []byte
	for {
		n, err := file.Read(piece)
		seen = append(seen, piece[:n]...)
		if bytes.Contains(seen, mark) {
			return true
		}
		if err != nil {
			return false
		}
		// The next piece may hold the rest of the mark.
		seen = append(seen[:0], seen[max(0, len(seen)-len(mark)):]...)
	}
}
