package usage

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// realPayload is the shape Claude Code 2.1.341 sent its status line on 2026-12-10,
// trimmed to the keys this reads plus two it must ignore: that account had a weekly
// window and no five-hour one.
func realPayload(resetsAt int64) []byte {
	return []byte(`{"session_id":"x","model":{"display_name":"Opus"},"rate_limits":{"seven_day":{"used_percentage":28,"resets_at":` +
		strconv.FormatInt(resetsAt, 10) + `}}}`)
}

func decodeSnapshot(t *testing.T, data []byte) map[string]any {
	t.Helper()
	var document map[string]any
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatalf("snapshot is not JSON: %v (%q)", err, data)
	}
	return document
}

func TestStatuslineSnapshot(t *testing.T) {
	t.Run("[TC-PDAGENT-159] a snapshot linked in from elsewhere stays a link, and its target is written", func(t *testing.T) {
		dir := t.TempDir()
		elsewhere := filepath.Join(t.TempDir(), "usage.json")
		link := filepath.Join(dir, ClaudeSnapshotName)
		if err := os.Symlink(elsewhere, link); err != nil {
			t.Fatal(err)
		}
		if err := WriteStatuslineSnapshot(dir, realPayload(testNow+3_600), testNow); err != nil {
			t.Fatal(err)
		}
		if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("the snapshot is no longer a link: %v", err)
		}
		info, err := os.Stat(elsewhere)
		if err != nil || info.Mode().Perm() != 0o600 || info.Size() == 0 {
			t.Fatalf("the target: %v %v", info, err)
		}
	})

	t.Run("[TC-PDAUTO-027] a payload's windows become the snapshot this package reads", func(t *testing.T) {
		payload := []byte(`{"rate_limits":{"five_hour":{"used_percentage":23.5,"resets_at":` + strconv.FormatInt(testNow+600, 10) +
			`},"seven_day":{"used_percentage":41.2,"resets_at":` + strconv.FormatInt(testNow+86_400, 10) + `}}}`)
		data, ok := SnapshotFromStatusline(payload, nil, testNow)
		if !ok {
			t.Fatal("no snapshot for a payload with two windows")
		}
		document := decodeSnapshot(t, data)
		if document["ts"] != float64(testNow) {
			t.Fatalf("ts = %v, want %d", document["ts"], testNow)
		}
		// Read back through the provider's own parser: the format is the one it reads.
		got := NormalizeWindows(ParseSnapshotWindows(any(document)), testNow)
		want := []struct {
			key             string
			used, remaining int
			resets          int64
		}{{WindowSession, 24, 76, testNow + 600}, {WindowWeekly, 41, 58, testNow + 86_400}}
		if len(got) != len(want) {
			t.Fatalf("windows = %+v, want %d", got, len(want))
		}
		for i, w := range want {
			if got[i].Key != w.key || mustInt(t, got[i].UsedPct, "used") != w.used || mustInt(t, got[i].RemainingPct, "remaining") != w.remaining || *got[i].ResetsAt != w.resets {
				t.Fatalf("window %d = %+v, want %+v", i, got[i], w)
			}
		}
	})

	t.Run("[TC-PDAUTO-027] a missing window is null, and the real payload's weekly window is read", func(t *testing.T) {
		data, ok := SnapshotFromStatusline(realPayload(testNow+3_600), nil, testNow)
		if !ok {
			t.Fatal("no snapshot for the real payload")
		}
		document := decodeSnapshot(t, data)
		if value, present := document["five_hour"]; !present || value != nil {
			t.Fatalf("five_hour = %v (present %v), want null", value, present)
		}
		weekly, _ := document["seven_day"].(map[string]any)
		if weekly["used_pct"] != float64(28) || weekly["remaining_pct"] != float64(72) || weekly["resets_at"] != float64(testNow+3_600) {
			t.Fatalf("seven_day = %v", weekly)
		}
		if _, present := document["session_id"]; present {
			t.Fatal("the snapshot copied a payload key it has no use for")
		}
	})

	t.Run("[TC-PDAUTO-027] a payload without limits writes nothing over the last numbers", func(t *testing.T) {
		for name, payload := range map[string]string{
			"before the first response": `{"session_id":"x"}`,
			"rate_limits null":          `{"rate_limits":null}`,
			"no number":                 `{"rate_limits":{"seven_day":{"resets_at":1}}}`,
			"a gateway spend limit":     `{"rate_limits":{"spend_limit":{"used_percentage":5,"resets_at":1}}}`,
			"not JSON":                  `{"rate_limits":`,
			"empty":                     ``,
		} {
			if data, ok := SnapshotFromStatusline([]byte(payload), nil, testNow); ok {
				t.Errorf("%s: wrote %s", name, data)
			}
		}
	})

	t.Run("[TC-PDAUTO-027] an idle session's older numbers never step the snapshot back", func(t *testing.T) {
		reset := testNow + 3_600
		weekly := func(used float64, resets int64) []byte {
			return []byte(`{"rate_limits":{"seven_day":{"used_percentage":` + strconv.FormatFloat(used, 'f', -1, 64) +
				`,"resets_at":` + strconv.FormatInt(resets, 10) + `}}}`)
		}
		previous := []byte(`{"ts":` + strconv.FormatInt(testNow-60, 10) + `,"five_hour":null,"seven_day":{"used_pct":28,"remaining_pct":72,"resets_at":` +
			strconv.FormatInt(reset, 10) + `}}`)
		for name, payload := range map[string][]byte{
			// The measured case: 4% from an idle session after 28% from a working one.
			"less used, same reset":         weekly(4, reset),
			"less used, a reset rounded":    weekly(4, reset+300),
			"an earlier window still shown": weekly(90, testNow-100),
		} {
			if data, ok := SnapshotFromStatusline(payload, previous, testNow); ok {
				t.Errorf("%s: replaced the snapshot with %s", name, data)
			}
		}
		used := func(data []byte, ok bool, window string) any {
			t.Helper()
			if !ok {
				t.Fatalf("a newer number was not written")
			}
			entry, _ := decodeSnapshot(t, data)[window].(map[string]any)
			return entry["used_pct"]
		}
		weeklyUsed := func(data []byte, ok bool) any { return used(data, ok, "seven_day") }
		if got := weeklyUsed(SnapshotFromStatusline(weekly(30, reset), previous, testNow)); got != float64(30) {
			t.Fatalf("more used in the same window: used_pct = %v, want 30", got)
		}
		if got := weeklyUsed(SnapshotFromStatusline(weekly(2, reset+7*86_400), previous, testNow)); got != float64(2) {
			t.Fatalf("the next window: used_pct = %v, want 2", got)
		}
		if got := weeklyUsed(SnapshotFromStatusline(weekly(4, reset), previous, reset+1)); got != float64(4) {
			t.Fatalf("after the stored window reset: used_pct = %v, want 4", got)
		}
		// One window improves and the other does not: the fresh one is written, the stale
		// one keeps the stored number, and a window the payload lacks stays while open.
		both := []byte(`{"ts":1,"five_hour":{"used_pct":50,"remaining_pct":50,"resets_at":` + strconv.FormatInt(testNow+600, 10) +
			`},"seven_day":{"used_pct":28,"remaining_pct":72,"resets_at":` + strconv.FormatInt(reset, 10) + `}}`)
		data, ok := SnapshotFromStatusline(weekly(29, reset), both, testNow)
		if got := used(data, ok, "five_hour"); got != float64(50) {
			t.Fatalf("a window the payload lacks: five_hour used_pct = %v, want the stored 50", got)
		}
		data, ok = SnapshotFromStatusline([]byte(`{"rate_limits":{"five_hour":{"used_percentage":60,"resets_at":`+strconv.FormatInt(testNow+600, 10)+
			`},"seven_day":{"used_percentage":4,"resets_at":`+strconv.FormatInt(reset, 10)+`}}}`), both, testNow)
		if got := used(data, ok, "five_hour"); got != float64(60) {
			t.Fatalf("five_hour used_pct = %v, want 60", got)
		}
		if got := used(data, ok, "seven_day"); got != float64(28) {
			t.Fatalf("seven_day used_pct = %v, want the stored 28", got)
		}
		if ts := decodeSnapshot(t, data)["ts"]; ts != float64(testNow) {
			t.Fatalf("ts = %v, want %d", ts, testNow)
		}
	})

	t.Run("[TC-PDAUTO-027] an account label the owner wrote survives the rewrite", func(t *testing.T) {
		data, _ := SnapshotFromStatusline(realPayload(testNow+60), []byte(`{"ts":1,"account":"work"}`), testNow)
		if got := decodeSnapshot(t, data)["account"]; got != "work" {
			t.Fatalf("account = %v, want work", got)
		}
		data, _ = SnapshotFromStatusline(realPayload(testNow+60), []byte(`{"account":"\u0007bell"}`), testNow)
		if _, present := decodeSnapshot(t, data)["account"]; present {
			t.Fatal("a label the contract refuses was kept")
		}
	})

	t.Run("[TC-PDAUTO-027] the file is replaced whole, at 0600, and left alone without numbers", func(t *testing.T) {
		dir := t.TempDir()
		if err := WriteStatuslineSnapshot(dir, realPayload(testNow+60), testNow); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, ClaudeSnapshotName)
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("mode = %v, want 0600", info.Mode().Perm())
		}
		before, _ := os.ReadFile(path)
		if err := WriteStatuslineSnapshot(dir, []byte(`{"session_id":"x"}`), testNow+5); err != nil {
			t.Fatal(err)
		}
		after, _ := os.ReadFile(path)
		if string(after) != string(before) {
			t.Fatalf("a payload without limits replaced the snapshot: %s", after)
		}
		entries, _ := os.ReadDir(dir)
		if len(entries) != 1 {
			t.Fatalf("left behind %d files, want only the snapshot", len(entries))
		}
		if err := WriteStatuslineSnapshot(filepath.Join(dir, "missing"), realPayload(testNow+60), testNow); err == nil {
			t.Fatal("a directory that does not exist was not an error")
		}
	})

	t.Run("[TC-PDAUTO-027] CLAUDE_CONFIG_DIR moves the snapshot with the settings", func(t *testing.T) {
		env := map[string]string{"CLAUDE_CONFIG_DIR": "/srv/claude-work"}
		if got := ClaudeConfigDir("/home/dev", func(name string) string { return env[name] }); got != "/srv/claude-work" {
			t.Fatalf("dir = %q", got)
		}
		if got := ClaudeConfigDir("/home/dev", func(string) string { return "" }); got != filepath.Join("/home/dev", ".claude") {
			t.Fatalf("dir = %q", got)
		}
		asked := ""
		provider := NewProvider("claude", RegistryOptions{
			Home: "/home/dev", Getenv: func(name string) string { return env[name] },
			ReadFile: func(path string) (string, bool) {
				if asked == "" {
					asked = path
				}
				return "", false
			},
		})
		provider.Windows(context.Background())
		if want := filepath.Join("/srv/claude-work", ClaudeSnapshotName); asked != want {
			t.Fatalf("read %q first, want %q", asked, want)
		}
	})
}

func TestStatuslineTime(t *testing.T) {
	const week = 7 * 24 * 3_600
	five, seven := testNow+9_000, testNow+400_000
	// drawn is what Claude Code 2.1.353 hands over (recorded 2026-12-20), cut to what is read.
	drawn := func(session string, count int, used, weekly int) []byte {
		return []byte(fmt.Sprintf(`{"session_id":%q,"version":"2.1.353","cost":{"total_cost_usd":0.0002,"total_duration_ms":29326,"total_api_duration_ms":%d},"rate_limits":{"five_hour":{"used_percentage":%d,"resets_at":%d},"seven_day":{"used_percentage":%d,"resets_at":%d}}}`, session, count, used, five, weekly, seven))
	}
	type draw struct {
		after   int64 // seconds since the first one
		payload []byte
		at      int64 // the time the file then says, in the same seconds
	}
	noCount := []byte(strings.Replace(string(drawn("a", 1, 63, 40)), `"total_api_duration_ms"`, `"other"`, 1))
	oddCount := []byte(strings.Replace(string(drawn("a", 1, 63, 40)), `"total_api_duration_ms":1`, `"total_api_duration_ms":"1"`, 1))
	for _, c := range []struct {
		name  string
		draws []draw
	}{
		{"drawn again while idle", []draw{{0, drawn("a", 308, 63, 40), 0}, {3, drawn("a", 308, 63, 40), 0}, {60, drawn("a", 308, 63, 40), 0}}},
		{"an answer that used next to nothing", []draw{{0, drawn("a", 308, 63, 40), 0}, {60, drawn("a", 614, 63, 40), 60}, {90, drawn("a", 614, 63, 40), 60}}},
		{"another number", []draw{{0, drawn("a", 308, 63, 40), 0}, {60, drawn("a", 308, 64, 40), 60}, {90, drawn("a", 308, 64, 40), 60}}},
		{"a lower one of an idle session", []draw{{0, drawn("a", 308, 82, 40), 0}, {60, drawn("b", 500, 63, 40), 0}}},
		{"two sessions in turn", []draw{{0, drawn("a", 308, 63, 40), 0}, {5, drawn("b", 500, 63, 40), 5}, {10, drawn("a", 308, 63, 40), 5}, {15, drawn("b", 500, 63, 40), 5}, {20, drawn("a", 614, 63, 40), 20}}},
		{"/clear, which carries the limits over", []draw{{0, drawn("a", 919, 64, 40), 0}, {5, drawn("b", 0, 64, 40), 0}, {10, drawn("b", 311, 64, 40), 10}}},
		{"two terminals on one session", []draw{{0, drawn("a", 621, 64, 40), 0}, {5, drawn("a", 500, 64, 40), 0}, {10, drawn("a", 621, 64, 40), 0}}},
		{"a window that is over", []draw{{0, drawn("a", 308, 63, 40), 0}, {9_500, drawn("a", 308, 63, 40), 0}, {9_600, drawn("a", 614, 63, 41), 9_600}}},
		{"no counter, as before it was read", []draw{{0, noCount, 0}, {3, noCount, 3}, {6, oddCount, 6}}},
	} {
		t.Run("[TC-PDAGENT-548] the time is the one of the last answer: "+c.name, func(t *testing.T) {
			var file []byte
			for i, d := range c.draws {
				if data, ok := SnapshotFromStatusline(d.payload, file, testNow+d.after); ok {
					file = data
				}
				if at := int64(decodeSnapshot(t, file)["ts"].(float64)) - testNow; at != d.at {
					t.Errorf("draw %d: the file says %d, want %d", i, at, d.at)
				}
			}
		})
	}

	t.Run("[TC-PDAGENT-548] the file of an older agent is taken once, and an account stays", func(t *testing.T) {
		file := []byte(fmt.Sprintf(`{"ts":%d,"account":"me","five_hour":{"used_pct":63,"remaining_pct":37,"resets_at":%d},"seven_day":{"used_pct":40,"remaining_pct":60,"resets_at":%d}}`, testNow-60, five, seven))
		data, ok := SnapshotFromStatusline(drawn("a", 308, 63, 40), file, testNow)
		if !ok || decodeSnapshot(t, data)["account"] != "me" {
			t.Fatalf("wrote %v %s", ok, data)
		}
		if again, ok := SnapshotFromStatusline(drawn("a", 308, 63, 40), data, testNow+3); ok {
			t.Errorf("wrote %s", again)
		}
	})

	t.Run("[TC-PDAGENT-548] the file remembers few sessions, and none for ever", func(t *testing.T) {
		var file []byte
		write := func(session string, count int, at int64) map[string]any {
			t.Helper()
			data, ok := SnapshotFromStatusline(drawn(session, count, 63, 40), file, at)
			if !ok {
				t.Fatalf("%s wrote nothing", session)
			}
			file = data
			sessions, _ := decodeSnapshot(t, file)["sessions"].(map[string]any)
			return sessions
		}
		var sessions map[string]any
		for i := 0; i < 3*sessionsMax; i++ {
			sessions = write(fmt.Sprintf("66956fee-7ca9-4f53-bb1c-%012d", i), 308, testNow+int64(i))
		}
		last := fmt.Sprintf("66956fee-7ca9-4f53-bb1c-%012d", 3*sessionsMax-1)
		if len(sessions) != sessionsMax || sessions[last] == nil || len(file) > 8<<10 {
			t.Errorf("%d sessions in %d bytes, the last of them %v", len(sessions), len(file), sessions[last])
		}
		if sessions = write("another", 1, testNow+week+200); len(sessions) != 1 {
			t.Errorf("%d sessions a week later", len(sessions))
		}
		if sessions = write(strings.Repeat("x", sessionNameMax+1), 1, testNow+week+201); len(sessions) != 1 {
			t.Errorf("a name of any length is kept: %d", len(sessions))
		}
	})
}
