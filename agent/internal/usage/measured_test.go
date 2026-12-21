package usage

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// eventAt is event with the line's own time; an empty one leaves the key out.
func eventAt(t *testing.T, timestamp string, usedPct float64, windowMinutes int, resetsAt int64) string {
	t.Helper()
	var record map[string]any
	if err := json.Unmarshal([]byte(event(usedPct, windowMinutes, resetsAt)), &record); err != nil {
		t.Fatalf("event: %v", err)
	}
	delete(record, "timestamp")
	if timestamp != "" {
		record["timestamp"] = timestamp
	}
	line, err := json.Marshal(record)
	if err != nil {
		t.Fatalf("event: %v", err)
	}
	return string(line)
}

// transcript writes one session transcript under root, last written to at modTime.
func transcript(t *testing.T, root, lines string, modTime int64) {
	t.Helper()
	path := filepath.Join(root, "2026", "07", "20", "rollout-a.jsonl")
	write(t, path, "{\"pad\":1}\n"+lines+"\n")
	at := time.Unix(modTime, 0)
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatalf("chtimes: %v", err)
	}
}

// isoTime is how the CLI writes a line's time.
func isoTime(sec int64) string {
	return time.Unix(sec, 0).UTC().Format("2006-01-02T15:04:05.000Z")
}

// codexChain is the codex provider as the registry builds it, over a transcript tree and
// an app server of the test's own.
func codexChain(t *testing.T, root string, now func() int64, ask TranscriptFunc) *FirstAnswering {
	t.Helper()
	procDir := t.TempDir()
	return NewFirstAnswering("codex",
		NewRolloutFileProvider(RolloutFileOptions{ID: "codex", Root: root, ProcDir: procDir, Now: now}),
		NewRPCCLIProvider(RPCCLIOptions{ID: "codex", ProcDir: procDir, Now: now, Transcript: ask}),
	)
}

func oneRow(t *testing.T, provider Provider, now func() int64) protocol.AgentUsage {
	t.Helper()
	rows := Collect(context.Background(), []Provider{provider}, now)
	if len(rows) != 1 {
		t.Fatalf("rows = %+v, want one", rows)
	}
	return rows[0]
}

func TestUsageIsDatedByItsMeasurement(t *testing.T) {
	const day = int64(86_400)
	weekly := testNow + 2*day
	measured := testNow - 3*day
	silent := func() (string, bool) { return "", false }

	t.Run("[TC-PDAGENT-545] a transcript's numbers are as old as their line", func(t *testing.T) {
		home := t.TempDir()
		// The file was written to a day after the limits were: model output follows them.
		transcript(t, filepath.Join(home, ".codex", "sessions"),
			eventAt(t, isoTime(measured), 40, 10_080, weekly)+"\n"+`{"type":"event_msg"}`, measured+day)
		// As the registry builds it: an open window means the CLI itself is never asked.
		provider := NewProvider("codex", RegistryOptions{Home: home, ProcDir: t.TempDir(), Now: fixedClock(testNow)})
		row := oneRow(t, provider, fixedClock(testNow))
		if len(row.Windows) != 1 {
			t.Fatalf("windows = %+v, want the open weekly one", row.Windows)
		}
		if row.Ts == nil || *row.Ts != measured {
			t.Fatalf("ts = %v, want the line's %d", row.Ts, measured)
		}
	})

	t.Run("[TC-PDAGENT-545] a line without a time it can read is dated by its file", func(t *testing.T) {
		for _, timestamp := range []string{"", "yesterday"} {
			root := t.TempDir()
			transcript(t, root, eventAt(t, timestamp, 40, 10_080, weekly), measured)
			row := oneRow(t, codexChain(t, root, fixedClock(testNow), silent), fixedClock(testNow))
			if row.Ts == nil || *row.Ts != measured {
				t.Fatalf("timestamp %q: ts = %v, want the file's %d", timestamp, row.Ts, measured)
			}
		}
	})

	t.Run("[TC-PDAGENT-545] a time ahead of this host's clock is now", func(t *testing.T) {
		root := t.TempDir()
		transcript(t, root, eventAt(t, isoTime(testNow+day), 40, 10_080, weekly), testNow)
		row := oneRow(t, codexChain(t, root, fixedClock(testNow), silent), fixedClock(testNow))
		if row.Ts == nil || *row.Ts != testNow {
			t.Fatalf("ts = %v, want %d", row.Ts, testNow)
		}
	})

	t.Run("[TC-PDAGENT-545] an app server's answer keeps the time it came, also from the cache", func(t *testing.T) {
		clock := testNow
		now := func() int64 { return clock }
		asks := 0
		answer := answerLine(t, map[string]any{
			"primary": map[string]any{"usedPercent": 12, "windowDurationMins": 10_080, "resetsAt": weekly},
		})
		// No transcript here, so the question goes to the CLI, which takes four seconds.
		provider := codexChain(t, t.TempDir(), now, func() (string, bool) {
			asks++
			clock += 4
			return answer, true
		})
		if row := oneRow(t, provider, now); *row.Ts != testNow+4 {
			t.Fatalf("ts = %d, want when the answer came (%d)", *row.Ts, testNow+4)
		}
		clock += 600
		row := oneRow(t, provider, now)
		if asks != 1 {
			t.Fatalf("asks = %d, want the cached answer", asks)
		}
		if *row.Ts != testNow+4 {
			t.Fatalf("ts = %d ten minutes later, want still %d", *row.Ts, testNow+4)
		}
		clock += rpcRefreshSec
		if row := oneRow(t, provider, now); asks != 2 || *row.Ts != clock {
			t.Fatalf("asks = %d, ts = %d, want a second answer dated %d", asks, *row.Ts, clock)
		}
	})

	t.Run("[TC-PDAGENT-545] the time is the answering source's, not the one before it", func(t *testing.T) {
		// The transcript's weekly window has reset, so the CLI is asked; its answer is of now.
		root := t.TempDir()
		transcript(t, root, eventAt(t, isoTime(measured), 40, 10_080, testNow-day), measured)
		answer := answerLine(t, map[string]any{
			"primary": map[string]any{"usedPercent": 0, "windowDurationMins": 10_080, "resetsAt": testNow + 7*day},
		})
		row := oneRow(t, codexChain(t, root, fixedClock(testNow), func() (string, bool) { return answer, true }), fixedClock(testNow))
		if len(row.Windows) != 1 || row.Ts == nil || *row.Ts != testNow {
			t.Fatalf("row = %+v, want the new window dated %d", row, testNow)
		}
	})
}
