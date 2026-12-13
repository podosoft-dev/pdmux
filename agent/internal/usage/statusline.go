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
// window is still open, is stale and loses.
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
	snapshot := map[string]any{"ts": nowSec}
	found := false
	for _, name := range statuslineWindows {
		kept := openWindow(stored, name, nowSec)
		var window struct {
			UsedPercentage *float64 `json:"used_percentage"`
			ResetsAt       *float64 `json:"resets_at"`
		}
		raw, present := document.RateLimits[name]
		if !present || json.Unmarshal(raw, &window) != nil || window.UsedPercentage == nil || !finite(*window.UsedPercentage) {
			// `null` is the snapshot's way to say "no such window" (see snapshot.go).
			if kept != nil {
				snapshot[name] = kept
			} else {
				snapshot[name] = nil
			}
			continue
		}
		used := clampPct(*window.UsedPercentage)
		entry := map[string]any{"used_pct": used, "remaining_pct": 100 - used}
		if window.ResetsAt != nil && finite(*window.ResetsAt) && *window.ResetsAt > 0 {
			entry["resets_at"] = int64(math.Floor(*window.ResetsAt))
		}
		if kept != nil && staler(entry, kept) {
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
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		return nil, false
	}
	return append(encoded, '\n'), true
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

// staler reports whether entry is older than the open window kept: the same window
// with less used, or an earlier window. An entry without a reset cannot be placed and
// is taken.
func staler(entry, kept map[string]any) bool {
	resets, ok := entry["resets_at"].(int64)
	if !ok {
		return false
	}
	keptResets := kept["resets_at"].(int64)
	if diff := resets - keptResets; diff > -sameWindowSlack && diff < sameWindowSlack {
		return entry["used_pct"].(float64) < kept["used_pct"].(float64)
	}
	return resets < keptResets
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
