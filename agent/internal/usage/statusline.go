package usage

// The other half of the snapshot provider: turning the payload Claude Code hands its
// status line command into the snapshot file this package reads.
//
// WHY THE STATUS LINE: Claude Code reports its plan limits nowhere else on disk. The
// payload carries `rate_limits.five_hour` / `rate_limits.seven_day`, each with
// `used_percentage` (0–100) and `resets_at` (epoch seconds); checked against the
// status line documentation and a real payload from Claude Code 2.1.341 on 2026-12-10.
// `rate_limits` is absent before the session's first response and for accounts
// without a plan limit, and either window may be absent on its own — that account
// had `seven_day` only.

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// ClaudeSnapshotName is the snapshot the status line wrapper writes and the claude
// provider reads, in Claude Code's configuration directory.
const ClaudeSnapshotName = "pdmux-usage.json"

// ClaudeConfigDir is Claude Code's configuration directory: `CLAUDE_CONFIG_DIR`
// when set, `~/.claude` otherwise — the directory its settings.json is read from.
func ClaudeConfigDir(home string, getenv func(string) string) string {
	if getenv != nil {
		if dir := getenv("CLAUDE_CONFIG_DIR"); dir != "" {
			return dir
		}
	}
	return filepath.Join(home, ".claude")
}

// statuslineWindows maps the payload's window names onto the snapshot's.
var statuslineWindows = []string{"five_hour", "seven_day"}

// sameWindowSlack is how far two resets_at may differ and still name one window. Claude
// Code reported whole hours on 2026-12-10; the slack only keeps a rounding change from
// reading as a new window, and is far below the five-hour window's length.
const sameWindowSlack = 15 * 60

// SnapshotFromStatusline renders a status line payload as a snapshot document. ok is
// false when the payload adds nothing, so the file and its ts stay as they were: a
// payload from before the first response, or one whose every number is older than
// the snapshot's. previous is the snapshot being replaced: an `account` label its
// owner wrote is kept, and so is any window the payload cannot improve on.
//
// ⚠ A payload's numbers are as old as that session's last response, not as old as the
// payload. Claude Code hands every session's status line the limits it last saw, and
// an idle session redraws too (a settings change, a mode switch). Measured 2026-12-10,
// one account on three hosts: an idle session wrote 4% used a minute after another
// had written 28% of the same weekly window. Usage within a window only grows, so a
// lower number for the same reset, or a number for an earlier reset while the stored
// window is still open, is stale and loses. The same numbers are new only when the API
// answered the session since (askedSince).
func SnapshotFromStatusline(payload, previous []byte, nowSec int64) ([]byte, bool) {
	var document struct {
		RateLimits map[string]json.RawMessage `json:"rate_limits"`
	}
	if json.Unmarshal(payload, &document) != nil || len(document.RateLimits) == 0 {
		return nil, false
	}
	var old any
	if len(previous) > 0 && json.Unmarshal(previous, &old) != nil {
		old = nil
	}
	stored, _ := old.(map[string]any)
	sessions, asked := askedSince(stored, payload, nowSec)
	snapshot := map[string]any{"ts": nowSec}
	found := false
	for _, name := range statuslineWindows {
		entry, kept := windowEntry(document.RateLimits[name]), openWindow(stored, name, nowSec)
		if entry != nil && kept != nil && staler(entry, kept, true) {
			asked = false // one number from before says it of the others in the same payload
		}
	}
	for _, name := range statuslineWindows {
		entry, kept := windowEntry(document.RateLimits[name]), openWindow(stored, name, nowSec)
		if entry == nil {
			// `null` is the snapshot's way to say "no such window" (see snapshot.go).
			if kept != nil {
				snapshot[name] = kept
			} else {
				snapshot[name] = nil
			}
			continue
		}
		if kept == nil && !asked {
			kept, _ = stored[name].(map[string]any) // a window that is over: the same numbers for it are old too
		}
		if kept != nil && staler(entry, kept, asked) {
			snapshot[name] = kept
			continue
		}
		snapshot[name] = entry
		found = true
	}
	if !found {
		return nil, false
	}
	if old != nil {
		if account := SnapshotAccount(old); account != "" {
			snapshot["account"] = account
		}
	}
	if len(sessions) > 0 {
		snapshot["sessions"] = sessions
	}
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		return nil, false
	}
	return append(encoded, '\n'), true
}

// windowEntry is a window of the payload as the snapshot holds it, nil for one without a number.
func windowEntry(raw json.RawMessage) map[string]any {
	var window struct {
		UsedPercentage *float64 `json:"used_percentage"`
		ResetsAt       *float64 `json:"resets_at"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &window) != nil || window.UsedPercentage == nil || !finite(*window.UsedPercentage) {
		return nil
	}
	used := clampPct(*window.UsedPercentage)
	entry := map[string]any{"used_pct": used, "remaining_pct": 100 - used}
	if window.ResetsAt != nil && finite(*window.ResetsAt) && *window.ResetsAt > 0 {
		entry["resets_at"] = int64(math.Floor(*window.ResetsAt))
	}
	return entry
}

// openWindow is the stored window called name, while its reset is still ahead. Only the
// three numbers the reader uses are carried over.
func openWindow(stored map[string]any, name string, nowSec int64) map[string]any {
	window, _ := stored[name].(map[string]any)
	used, usedOK := window["used_pct"].(float64)
	resets, resetsOK := window["resets_at"].(float64)
	if !usedOK || !resetsOK || !finite(used) || !finite(resets) || int64(resets) <= nowSec {
		return nil
	}
	used = clampPct(used)
	return map[string]any{"used_pct": used, "remaining_pct": 100 - used, "resets_at": int64(resets)}
}

// staler reports whether entry is older than the stored window kept: the same window with
// less used, or an earlier window. Without an answer to its session since (asked), the same
// numbers are old too. An entry without a reset cannot be placed and is taken, unless those
// two say that nothing is new.
func staler(entry, kept map[string]any, asked bool) bool {
	used, usedOK := kept["used_pct"].(float64)
	resets, ok := entry["resets_at"].(int64)
	keptResets, keptOK := wholeSeconds(kept["resets_at"])
	if !ok || !keptOK {
		return !asked && ok == keptOK && usedOK && entry["used_pct"].(float64) == used
	}
	if diff := resets - keptResets; diff > -sameWindowSlack && diff < sameWindowSlack {
		return usedOK && (entry["used_pct"].(float64) < used || !asked && entry["used_pct"].(float64) == used)
	}
	return resets < keptResets
}

func wholeSeconds(value any) (int64, bool) {
	switch value := value.(type) {
	case int64:
		return value, true
	case float64:
		return int64(value), finite(value)
	}
	return 0, false
}

// What the snapshot remembers of the sessions that wrote it: at most sessionsMax of them, each
// for as long as the longest window. One that is forgotten is taken as new once.
const (
	sessionsMax    = 32
	sessionsKeep   = 7 * 24 * 60 * 60
	sessionNameMax = 64
)

// askedSince says whether the API answered the payload's session since that one last wrote the
// snapshot, and gives the sessions to remember from now on.
//
// ⚠ THE SAME NUMBERS CAN BE NEW OR OLD, and only `cost.total_api_duration_ms` tells. Claude Code
// 2.1.353 counts in it the calls the API answered (2026-12-20): it moves with every answer, and
// not when an idle session is drawn again, nor with a call that failed. A resumed session goes on
// from its count, and sends no limits before its first answer. /clear starts a session at 0 that
// carries the limits of the one before, so at 0 nothing was asked. Two terminals on one session
// count apart; the lower of the two then adds no time.
//
// A payload without the count, and a session the snapshot does not know, as in a file of an
// older agent, are taken as asked.
func askedSince(stored map[string]any, payload []byte, nowSec int64) (map[string]any, bool) {
	var document struct {
		SessionID string `json:"session_id"`
		Cost      struct {
			APIMs any `json:"total_api_duration_ms"`
		} `json:"cost"`
	}
	_ = json.Unmarshal(payload, &document) // what cannot be read is absent
	name := document.SessionID
	count, counted := document.Cost.APIMs.(float64)
	sessions := map[string]any{}
	remembered, _ := stored["sessions"].(map[string]any)
	for id, value := range remembered {
		session, _ := value.(map[string]any)
		at, ok := wholeSeconds(session["ts"])
		if had, counted := session["api_ms"].(float64); ok && counted && at > nowSec-sessionsKeep && at <= nowSec && id != name {
			sessions[id] = map[string]any{"ts": at, "api_ms": had}
		}
	}
	for len(sessions) >= sessionsMax {
		oldest, oldestAt := "", int64(math.MaxInt64)
		for id, value := range sessions {
			if at := value.(map[string]any)["ts"].(int64); at < oldestAt || at == oldestAt && id < oldest {
				oldest, oldestAt = id, at
			}
		}
		delete(sessions, oldest)
	}
	if name == "" || len(name) > sessionNameMax || !counted || !finite(count) {
		return sessions, true
	}
	session, _ := remembered[name].(map[string]any)
	had, _ := session["api_ms"].(float64) // 0 for a session it does not know
	sessions[name] = map[string]any{"ts": nowSec, "api_ms": math.Max(had, count)}
	return sessions, count > had
}

// previousSnapshotMax bounds the read of the snapshot being replaced; a real one is
// a few hundred bytes.
const previousSnapshotMax = 64 << 10

// WriteStatuslineSnapshot writes the snapshot a payload describes into dir, through
// a sibling temporary and a rename, at mode 0600. It writes nothing when the payload
// has no window. The reader can never see half a file, and a file somebody else could
// read never exists.
func WriteStatuslineSnapshot(dir string, payload []byte, nowSec int64) error {
	path := filepath.Join(dir, ClaudeSnapshotName)
	var previous []byte
	if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Size() <= previousSnapshotMax {
		previous, _ = os.ReadFile(path)
	}
	data, ok := SnapshotFromStatusline(payload, previous, nowSec)
	if !ok {
		return nil
	}
	// A snapshot linked in from elsewhere stays a link: the rename goes onto the
	// file it points to. The file stays user-only, as this one always was.
	path, err := sys.ResolveLink(path)
	if err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if err := temporary.Chmod(0o600); err != nil {
		temporary.Close()
		return err
	}
	if _, err := temporary.Write(data); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), path)
}
