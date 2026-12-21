package usage

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// claudeHost is the claude provider as the registry builds it, over a home whose snapshot
// file holds text ("" for none) and a process table with `running` processes of the CLI.
func claudeHost(t *testing.T, text string, running int) Provider {
	t.Helper()
	home := t.TempDir()
	if text != "" {
		write(t, filepath.Join(home, ".claude", ClaudeSnapshotName), text)
	}
	table := map[string]string{"1": "init"}
	for pid := range running {
		table[string(rune('2'+pid))] = "claude"
	}
	return NewProvider("claude", RegistryOptions{
		Home: home, ProcDir: fakeProcTable(t, table), Now: fixedClock(testNow),
		Getenv: func(string) string { return "" },
	})
}

func usedUntil(resetsAt any) map[string]any {
	return map[string]any{"used_pct": 80, "remaining_pct": 20, "resets_at": resetsAt}
}

func TestUsageSaysWhenEverythingReset(t *testing.T) {
	const hour, day = int64(3_600), int64(86_400)
	collect := func(provider Provider) []protocol.AgentUsage {
		return Collect(context.Background(), []Provider{provider}, fixedClock(testNow))
	}

	t.Run("[TC-PDAGENT-546] every window has reset and nothing runs: no windows, the last reset, the measurement's time", func(t *testing.T) {
		rows := collect(claudeHost(t, snapshotJSON(t, map[string]any{
			"ts": testNow - 4*day, "account": "work",
			"five_hour": usedUntil(testNow - 4*day + hour), "seven_day": usedUntil(testNow - day),
		}), 0))
		if len(rows) != 1 {
			t.Fatalf("rows = %+v, want one: an account with everything left is not one nobody measured", rows)
		}
		wire, err := json.Marshal(rows[0])
		if err != nil {
			t.Fatal(err)
		}
		const want = `{"provider":"claude","account":"work","processes":0,"ts":1784654400,"windows":[],"resetAt":1784913600}`
		if string(wire) != want {
			t.Fatalf("row = %s\nwant  %s", wire, want)
		}
	})

	t.Run("[TC-PDAGENT-546] the same beside running processes", func(t *testing.T) {
		rows := collect(claudeHost(t, snapshotJSON(t, map[string]any{"ts": testNow - 2*day, "seven_day": usedUntil(testNow - day)}), 2))
		if len(rows) != 1 || rows[0].Processes != 2 || rows[0].ResetAt == nil || *rows[0].ResetAt != testNow-day {
			t.Fatalf("rows = %+v, want two processes and the reset", rows)
		}
	})

	for name, document := range map[string]any{
		"a window is open":                           map[string]any{"ts": testNow - day, "five_hour": usedUntil(testNow - hour), "seven_day": usedUntil(testNow + day)},
		"a window does not say when it resets":       map[string]any{"ts": testNow - day, "five_hour": map[string]any{"used_pct": 5}, "seven_day": usedUntil(testNow - hour)},
		"a window's reset cannot be read":            map[string]any{"ts": testNow - day, "five_hour": usedUntil("soon"), "seven_day": usedUntil(testNow - hour)},
		"an open window has no number":               map[string]any{"ts": testNow - day, "five_hour": map[string]any{"resets_at": testNow + hour}, "seven_day": usedUntil(testNow - hour)},
		"a window says neither how much nor when":    map[string]any{"ts": testNow - day, "five_hour": map[string]any{}, "seven_day": usedUntil(testNow - hour)},
		"a reset of zero is no reset":                map[string]any{"ts": testNow - day, "five_hour": usedUntil(0), "seven_day": usedUntil(testNow - hour)},
		"only five hours are known, the week null":   map[string]any{"ts": testNow - day, "five_hour": usedUntil(testNow - hour), "seven_day": nil},
		"only five hours are known, the week unsaid": map[string]any{"ts": testNow - day, "five_hour": usedUntil(testNow - hour)},
		"the snapshot names no window":               map[string]any{"ts": testNow - day, "five_hour": nil, "seven_day": nil},
		"the reset is more than 30 days ago":         map[string]any{"ts": testNow - 33*day, "seven_day": usedUntil(testNow - 30*day - 1)},
	} {
		t.Run("[TC-PDAGENT-546] says nothing of a reset when "+name, func(t *testing.T) {
			// One process runs, so there is a row whatever the snapshot holds.
			rows := collect(claudeHost(t, snapshotJSON(t, document), 1))
			if len(rows) != 1 || rows[0].ResetAt != nil {
				t.Fatalf("rows = %+v, want one without a reset", rows)
			}
		})
	}

	t.Run("[TC-PDAGENT-546] a CLI that never ran and a file that cannot be read have no row", func(t *testing.T) {
		for _, text := range []string{"", `{"ts":1784654400,"seven_day":{"used_pct":80,"resets_at":17849`} {
			if rows := collect(claudeHost(t, text, 0)); len(rows) != 0 {
				t.Fatalf("snapshot %q: rows = %+v, want none", text, rows)
			}
		}
	})

	t.Run("[TC-PDAGENT-546] a reset of 30 days ago is still said", func(t *testing.T) {
		rows := collect(claudeHost(t, snapshotJSON(t, map[string]any{"ts": testNow - 33*day, "seven_day": usedUntil(testNow - 30*day)}), 0))
		if len(rows) != 1 || rows[0].ResetAt == nil {
			t.Fatalf("rows = %+v, want the reset", rows)
		}
	})

	t.Run("[TC-PDAGENT-546] the measurement is never later than the reset, nor invented", func(t *testing.T) {
		// An idle session redraws its status line with the limits it last saw, and the
		// snapshot is dated by the redraw. Dated now, it would outrank another host's numbers.
		rows := collect(claudeHost(t, snapshotJSON(t, map[string]any{"ts": testNow, "seven_day": usedUntil(testNow - day)}), 0))
		if len(rows) != 1 || rows[0].Ts == nil || *rows[0].Ts != testNow-day {
			t.Fatalf("rows = %+v, want ts at the reset", rows)
		}
		rows = collect(claudeHost(t, snapshotJSON(t, map[string]any{"seven_day": usedUntil(testNow - day)}), 0))
		if len(rows) != 1 || rows[0].Ts != nil {
			t.Fatalf("rows = %+v, want no ts: the snapshot does not say when", rows)
		}
	})

	t.Run("[TC-PDAGENT-546] limits that have all reset are not reported as missing", func(t *testing.T) {
		lines := []string{}
		collector := NewCachedCollector(CachedCollectorOptions{
			Providers: []Provider{claudeHost(t, snapshotJSON(t, map[string]any{"ts": testNow - 2*day, "seven_day": usedUntil(testNow - day)}), 1)},
			Now:       fixedClock(testNow),
			Log:       log.New(log.Options{Sink: func(line string) { lines = append(lines, line) }}),
		})
		collector.Collect(t.Context())
		if got := collector.Unavailable(); len(got) != 0 {
			t.Fatalf("unavailable = %v, want none: the source was read", got)
		}
		if logged := strings.Join(lines, "\n"); strings.Contains(logged, "reported no budget") {
			t.Fatalf("log = %s", logged)
		}
	})
}

// resetOnce says everything reset on its first read and panics on the next ones.
type resetOnce struct{ reads int }

func (*resetOnce) ID() string                       { return "once" }
func (*resetOnce) ProcessCount(context.Context) int { return 0 }
func (*resetOnce) ResetAt() int64                   { return testNow - 60 }
func (p *resetOnce) Windows(context.Context) []protocol.UsageWindow {
	if p.reads++; p.reads > 1 {
		panic("boom")
	}
	return nil
}

func TestResetIsOfThisRead(t *testing.T) {
	t.Run("[TC-PDAGENT-546] a read that failed does not repeat the one before", func(t *testing.T) {
		provider := &resetOnce{}
		if rows := Collect(t.Context(), []Provider{provider}, fixedClock(testNow)); len(rows) != 1 {
			t.Fatalf("rows = %+v, want the reset", rows)
		}
		if rows := Collect(t.Context(), []Provider{provider}, fixedClock(testNow)); len(rows) != 0 {
			t.Fatalf("rows = %+v after a failed read, want none", rows)
		}
	})
}

func TestCodexSaysWhenEverythingReset(t *testing.T) {
	const day = int64(86_400)
	over := func(resetsAt int64) map[string]any {
		return map[string]any{"usedPercent": 80, "windowDurationMins": 10_080, "resetsAt": resetsAt}
	}
	// A transcript of three days ago whose week ended yesterday.
	finishedWeek := func(t *testing.T) string {
		root := t.TempDir()
		transcript(t, root, eventAt(t, isoTime(testNow-3*day), 80, 10_080, testNow-day), testNow-3*day)
		return root
	}

	t.Run("[TC-PDAGENT-546] the CLI's own answer, when its windows reset before it is asked again", func(t *testing.T) {
		clock := testNow
		now := func() int64 { return clock }
		provider := codexChain(t, finishedWeek(t), now, func() (string, bool) {
			return answerLine(t, map[string]any{"primary": over(testNow + 300), "secondary": nil}), true
		})
		if row := oneRow(t, provider, now); len(row.Windows) != 1 || row.ResetAt != nil {
			t.Fatalf("row = %+v, want the open window alone", row)
		}
		clock += 400
		row := oneRow(t, provider, now)
		if len(row.Windows) != 0 || row.ResetAt == nil || *row.ResetAt != testNow+300 || row.Ts == nil || *row.Ts != testNow {
			t.Fatalf("row = %+v, want the reset and the time of the answer", row)
		}
	})

	t.Run("[TC-PDAGENT-546] an answer whose windows are already over", func(t *testing.T) {
		asks := 0
		provider := codexChain(t, t.TempDir(), fixedClock(testNow), func() (string, bool) {
			asks++
			return answerLine(t, map[string]any{"primary": over(testNow - 60)}), true
		})
		for range 2 {
			if row := oneRow(t, provider, fixedClock(testNow)); row.ResetAt == nil || *row.ResetAt != testNow-60 {
				t.Fatalf("row = %+v, want the reset", row)
			}
		}
		if asks != 1 {
			t.Fatalf("asks = %d, want the hold-off an answer without an open window has", asks)
		}
	})

	for name, ask := range map[string]TranscriptFunc{
		"does not answer":                   func() (string, bool) { return "", false },
		"answers with an error":             func() (string, bool) { return `{"jsonrpc":"2.0","id":2,"error":{"code":-32600,"message":"no"}}`, true },
		"answers that there are no windows": func() (string, bool) { return answerLine(t, map[string]any{"primary": nil, "secondary": nil}), true },
		"names a window without its length": func() (string, bool) {
			return answerLine(t, map[string]any{"primary": over(testNow - 60), "secondary": map[string]any{"usedPercent": 90, "resetsAt": testNow + day}}), true
		},
	} {
		t.Run("[TC-PDAGENT-546] an old transcript does not speak for a CLI that "+name, func(t *testing.T) {
			provider := codexChain(t, finishedWeek(t), fixedClock(testNow), ask)
			if rows := Collect(t.Context(), []Provider{provider}, fixedClock(testNow)); len(rows) != 0 {
				t.Fatalf("rows = %+v, want none: what is left is not known", rows)
			}
		})
	}

	t.Run("[TC-PDAGENT-546] a CLI that stopped answering takes its earlier answer with it", func(t *testing.T) {
		clock := testNow
		now := func() int64 { return clock }
		answers := true
		provider := codexChain(t, t.TempDir(), now, func() (string, bool) {
			return answerLine(t, map[string]any{"primary": over(testNow + 300)}), answers
		})
		oneRow(t, provider, now)
		answers = false
		clock += rpcRefreshSec
		if rows := Collect(t.Context(), []Provider{provider}, now); len(rows) != 0 {
			t.Fatalf("rows = %+v, want none", rows)
		}
	})
}
