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
	"strings"
	"time"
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
}

// recordMax bounds a record file; anything larger was not written by a hook.
const recordMax = 4 << 10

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

// TmuxKey names a tmux pane. Pane ids restart at %0 on every tmux server, so
// the server's socket is part of the key.
func TmuxKey(socket, pane string) string {
	sum := sha256.Sum256([]byte(socket))
	return "t-" + hex.EncodeToString(sum[:6]) + "-" + strings.TrimPrefix(pane, "%")
}

// KeyFromEnv names the terminal a hook runs in, from the environment its CLI
// inherited: a tmux pane first, since a tmux client inside a native session
// puts the CLI in the pane, then a native session. ok is false outside both.
func KeyFromEnv(getenv func(string) string) (string, bool) {
	if pane, tmux := getenv("TMUX_PANE"), getenv("TMUX"); pane != "" && tmux != "" {
		socket, _, _ := strings.Cut(tmux, ",")
		return TmuxKey(socket, pane), true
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

// Remove drops a terminal's record, as when its CLI ends.
func (s *HookStore) Remove(key string) error {
	file, err := s.path(key)
	if err != nil {
		return err
	}
	if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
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
