package usage

// Provider #1 — a statusline/OAuth-usage snapshot file on disk.
//
// WHY A FILE: one popular coding CLI exposes its rate limits ONLY inside the
// JSON payload it hands to a user-supplied statusline command. There is no
// `usage` subcommand and nothing on disk caches the bars, so the integration is
// a small wrapper that tees that payload into a snapshot file which this
// provider reads. The agent therefore never has to run the CLI or hold its
// credentials.
//
// Shape (both polarities stored, keys named by window length):
//
//	{"ts":1784982799,
//	 "five_hour":{"used_pct":3,"remaining_pct":97,"resets_at":1784983800},
//	 "seven_day":null,
//	 "account":"work"}
//
// `account` is optional: a label the wrapper's owner chose for the account the
// numbers belong to, so two hosts on one subscription read as one account. It
// is the wrapper's to write; this agent never derives it from a credential.
//
// Ported from apps/agent/src/usage/snapshot-file.ts.

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// snapshotKeys maps a snapshot key onto a protocol window key, NAMED BY LENGTH
// rather than by position.
//
// It is an ordered slice and not a map because Go randomises map iteration: the
// window order would then change from pass to pass and the card's bars would
// swap places while nothing about the account had moved.
var snapshotKeys = []struct{ source, window string }{
	{"five_hour", WindowSession},
	{"session", WindowSession},
	{"seven_day", WindowWeekly},
	{"weekly", WindowWeekly},
}

// ParseSnapshotWindows turns a decoded snapshot document into raw windows.
// Unknown keys are ignored, so a wrapper may write whatever else it likes
// alongside them.
func ParseSnapshotWindows(document any) []RawWindow {
	record, ok := document.(map[string]any)
	if !ok {
		return nil
	}
	out := []RawWindow{}
	for _, mapping := range snapshotKeys {
		// A key that is absent, null, or not an object describes a window the CLI
		// does not have — `seven_day: null` is the documented way to say so.
		entry, ok := record[mapping.source].(map[string]any)
		if !ok {
			continue
		}
		out = append(out, RawWindow{
			Key:          mapping.window,
			UsedPct:      numAt(entry, "used_pct", "usedPct"),
			RemainingPct: numAt(entry, "remaining_pct", "remainingPct"),
			ResetsAt:     numAt(entry, "resets_at", "resetsAt"),
		})
	}
	return out
}

// ReadFileFunc reads a whole file. ok is false when it is missing or unreadable,
// which for a snapshot means "the CLI is not installed or never ran" — a fact,
// not an error to report.
type ReadFileFunc func(path string) (string, bool)

// SnapshotFileOptions configures one snapshot-file provider.
type SnapshotFileOptions struct {
	ID string
	// Path is the absolute path of the snapshot file.
	Path string
	// Fallbacks are read, in order, when Path is missing.
	//
	// WHY MORE THAN ONE PATH: this agent does not write the snapshot — a statusline
	// wrapper the operator installs does, and that wrapper long outlives any one
	// deployment's idea of where the file goes. Measured here: a wrapper left over from
	// the predecessor tool was writing a perfectly-shaped snapshot every few seconds
	// into `~/.claude/dev-ws-usage.json` while this agent read `~/.claude/pdmux-usage.json`
	// and reported nothing. Nobody was wrong; the two just never agreed on a name.
	// Reading a short list of known names costs one `stat` per miss and makes the
	// common case — an operator who already had a working wrapper — simply work.
	Fallbacks []string
	// ProcessName defaults to ID — a provider is identified by its binary name.
	ProcessName string
	ReadFile    ReadFileFunc
	Now         func() int64
	ProcDir     string
}

// SnapshotFileProvider reads one snapshot file and counts one process name.
type SnapshotFileProvider struct {
	id          string
	path        string
	fallbacks   []string
	processName string
	read        ReadFileFunc
	now         func() int64
	procDir     string

	mu       sync.Mutex
	account  string
	measured int64
	resetAt  int64
}

// maxAccount is the contract's cap on a usage row's account.
const maxAccount = 64

// SnapshotAccount is the snapshot's `account` label, or "" when it has none or
// one the contract would refuse (empty, too long, a control character).
func SnapshotAccount(document any) string {
	record, ok := document.(map[string]any)
	if !ok {
		return ""
	}
	account, _ := record["account"].(string)
	account = strings.TrimSpace(account)
	if account == "" || utf8.RuneCountInString(account) > maxAccount || strings.IndexFunc(account, unicode.IsControl) >= 0 {
		return ""
	}
	return account
}

// Account is the label the last snapshot read gave its account, "" when none.
func (p *SnapshotFileProvider) Account() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.account
}

// MeasuredAt is when the last snapshot read was written, in epoch seconds; 0 when it
// did not say.
func (p *SnapshotFileProvider) MeasuredAt() int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.measured
}

// ResetAt is when the last window of the last snapshot read reset, in epoch seconds, once
// all of them have; 0 otherwise.
func (p *SnapshotFileProvider) ResetAt() int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.resetAt
}

// SnapshotTime is a snapshot's `ts` in epoch seconds, or 0 when it has none. A value
// past the year 33658 in seconds is read as milliseconds, and a time ahead of now (a
// clock that differs from the writer's) as now: it is the age that matters, and an
// age below zero is not one.
func SnapshotTime(document any, nowSec int64) int64 {
	record, ok := document.(map[string]any)
	if !ok {
		return 0
	}
	value, ok := record["ts"].(float64)
	if !ok || !finite(value) || value <= 0 {
		return 0
	}
	if value > 1e12 {
		value /= 1000
	}
	seconds := int64(math.Floor(value))
	if seconds > nowSec {
		return nowSec
	}
	return seconds
}

// NewSnapshotFileProvider builds a provider, filling in the host defaults for
// anything omitted.
func NewSnapshotFileProvider(options SnapshotFileOptions) *SnapshotFileProvider {
	provider := &SnapshotFileProvider{
		id:          options.ID,
		path:        options.Path,
		fallbacks:   options.Fallbacks,
		processName: options.ProcessName,
		read:        options.ReadFile,
		now:         options.Now,
		procDir:     options.ProcDir,
	}
	if provider.processName == "" {
		provider.processName = options.ID
	}
	if provider.read == nil {
		provider.read = ReadTextFile
	}
	if provider.now == nil {
		provider.now = nowSeconds
	}
	return provider
}

// ID is the provider id, echoed to the server as-is.
func (p *SnapshotFileProvider) ID() string { return p.id }

// ProcessCount counts live processes of the CLI by exact name.
func (p *SnapshotFileProvider) ProcessCount(ctx context.Context) int {
	return CountProcesses(ctx, p.processName, ProcessCountOptions{ProcDir: p.procDir})
}

// Paths are the snapshot locations this provider will read, in order.
func (p *SnapshotFileProvider) Paths() []string {
	return append([]string{p.path}, p.fallbacks...)
}

// Windows reads the snapshot and normalises it.
//
// The first path that yields a readable file wins; a fallback is consulted only when the
// preferred one is absent, so moving a wrapper to the canonical name always takes effect
// immediately rather than being shadowed by a stale legacy file.
func (p *SnapshotFileProvider) Windows(ctx context.Context) []protocol.UsageWindow {
	empty := []protocol.UsageWindow{}
	var text string
	var ok bool
	for _, candidate := range p.Paths() {
		if candidate == "" {
			continue
		}
		if text, ok = p.read(candidate); ok {
			break
		}
	}
	// No file anywhere = the CLI is not installed, never ran, or has no wrapper. No
	// rows, no zeros.
	if !ok {
		p.setRead("", 0, 0)
		return empty
	}
	var document any
	if err := json.Unmarshal([]byte(text), &document); err != nil {
		// A half-written file: the wrapper rewrites this snapshot while we read it,
		// so a truncated document is an ordinary race and the next pass gets it.
		p.setRead("", 0, 0)
		return empty
	}
	now := p.now()
	raws := ParseSnapshotWindows(document)
	p.setRead(SnapshotAccount(document), SnapshotTime(document, now), lastReset(raws, now))
	return NormalizeWindows(raws, now)
}

func (p *SnapshotFileProvider) setRead(account string, measured, resetAt int64) {
	p.mu.Lock()
	p.account = account
	p.measured = measured
	p.resetAt = resetAt
	p.mu.Unlock()
}

// ReadTextFile is the default ReadFileFunc.
func ReadTextFile(path string) (string, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", false
	}
	return string(data), true
}
