package agent

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// inletFile keeps, in the state directory, which prompts went to an AI CLI by its own means.
//
// ⚠ NEVER THE TEXT, AND WRITTEN BEFORE THE TEXT GOES. A connection that dropped or an agent
// that restarted leaves the server without its answer, and the server asks again under the same
// commandId: what is here says that the prompt went, so it does not go twice. One that was
// refused leaves nothing.
const inletFile = "inlet.json"

const (
	// inletKeep is longer than any server holds a message (an hour).
	inletKeep = 24 * time.Hour
	inletMax  = 512
	// inletHeld is longer than a server asks again for one message (it holds one for an hour).
	inletHeld = 2 * time.Hour
)

// inletGiven is one prompt that was handed over. Taken is that the CLI said it has it.
type inletGiven struct {
	At    int64 `json:"at"`
	Taken bool  `json:"taken,omitempty"`
	// Try is the id it went under the last time (inletTry).
	Try string `json:"try"`
	// Session and Key are where it went: only a process of that session may say what became of it.
	Session string `json:"session"`
	Key     string `json:"key"`
}

type inletLedger struct {
	mu sync.Mutex
	// path is the file, "" for one kept in memory only.
	path   string
	loaded bool
	given  map[string]inletGiven
	now    func() time.Time
}

var errInletDamaged = errors.New("the record of the prompts that were handed over is damaged")

// ready is why nothing can be handed over now, nil when it can.
func (l *inletLedger) ready() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.load()
}

func (l *inletLedger) load() error {
	if l.loaded {
		return nil
	}
	given := map[string]inletGiven{}
	if l.path != "" {
		data, err := os.ReadFile(l.path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err == nil && (json.Unmarshal(data, &given) != nil || given == nil) {
			// ⚠ A DAMAGED FILE IS NOT AN EMPTY ONE: what it held may be asked for again. Once
			// nobody asks any more for what was written last, the next write replaces it.
			info, err := os.Stat(l.path)
			if err != nil {
				return err
			}
			if l.clock().Sub(info.ModTime()) < inletHeld {
				return errInletDamaged
			}
			given = map[string]inletGiven{}
		}
	}
	l.given, l.loaded = given, true
	return nil
}

func (l *inletLedger) clock() time.Time {
	if l.now != nil {
		return l.now()
	}
	return time.Now()
}

// change keeps what fn did to the prompts, on the disk first: what could not be written is not
// so in memory either.
func (l *inletLedger) change(fn func(map[string]inletGiven)) error {
	if err := l.load(); err != nil {
		return err
	}
	next := make(map[string]inletGiven, len(l.given)+1)
	oldest := l.clock().Add(-inletKeep).UnixMilli()
	for id, given := range l.given {
		if given.At >= oldest {
			next[id] = given
		}
	}
	fn(next)
	if len(next) > inletMax {
		ids := make([]string, 0, len(next))
		for id := range next {
			ids = append(ids, id)
		}
		sort.Slice(ids, func(i, j int) bool { return next[ids[i]].At < next[ids[j]].At })
		for _, id := range ids[:len(ids)-inletMax] {
			delete(next, id)
		}
	}
	if l.path != "" {
		if err := l.write(next); err != nil {
			return err
		}
	}
	l.given = next
	return nil
}

func (l *inletLedger) write(given map[string]inletGiven) error {
	data, err := json.Marshal(given)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(l.path), 0o700); err != nil {
		return err
	}
	// CreateTemp makes it 0600.
	file, err := os.CreateTemp(filepath.Dir(l.path), "."+inletFile+"-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if err == nil {
		// Before the rename: a machine that stops would leave the new name on an empty file.
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(file.Name(), l.path); err != nil {
		return err
	}
	// The new name too. Windows has no way to, and no way in either.
	if folder, err := os.Open(filepath.Dir(l.path)); err == nil {
		_ = folder.Sync()
		_ = folder.Close()
	}
	return nil
}

// get is what is known of prompt id. An unreadable ledger is an error: nobody can say then
// whether the prompt went.
func (l *inletLedger) get(id string) (inletGiven, bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.load(); err != nil {
		return inletGiven{}, false, err
	}
	given, ok := l.given[id]
	return given, ok, nil
}

// hand records that prompt id goes to the session now, under the id try.
func (l *inletLedger) hand(id, try, session, key string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.change(func(given map[string]inletGiven) {
		given[id] = inletGiven{At: l.clock().UnixMilli(), Try: try, Session: session, Key: key}
	})
}

// settle records what became of prompt id: the CLI has it, or it never went in.
func (l *inletLedger) settle(id string, taken bool) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.change(func(given map[string]inletGiven) {
		if was, ok := given[id]; ok && taken {
			was.Taken = true
			given[id] = was
		} else if !was.Taken {
			delete(given, id)
		}
	})
}
