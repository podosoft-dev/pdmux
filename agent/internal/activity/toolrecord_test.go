//go:build !windows

package activity

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func recordDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "activity")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestParseToolHook(t *testing.T) {
	at := time.UnixMilli(1_800_000_000_000)

	t.Run("[TC-PDAGENT-207] a hook's call start, success and failure become lines, with the command or the path", func(t *testing.T) {
		start, ok := ParseToolHook("claude", []byte(`{"session_id":"s","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"bun test","description":"run"},"tool_use_id":"toolu_1"}`), at)
		if !ok || start.Kind != LineStart || start.Tool != "Bash" || start.Command != "bun test" || start.ID != "toolu_1" || start.At != at.UnixMilli() {
			t.Fatalf("start = %+v %v", start, ok)
		}
		end, ok := ParseToolHook("claude", []byte(`{"hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"bun test"},"tool_response":{"stdout":"ok","interrupted":false},"tool_use_id":"toolu_1"}`), at)
		// An end that names its call says nothing more: the start holds the command.
		if !ok || end.Kind != LineEnd || end.Failed || end.ID != "toolu_1" || end.Command != "" {
			t.Fatalf("end = %+v %v", end, ok)
		}
		failed, ok := ParseToolHook("claude", []byte(`{"hook_event_name":"PostToolUseFailure","tool_name":"Bash","tool_input":{"command":"exit 3"},"tool_use_id":"toolu_2","error":"Exit code 3","is_interrupt":false}`), at)
		if !ok || failed.Kind != LineEnd || !failed.Failed {
			t.Fatalf("failure = %+v %v", failed, ok)
		}
		edit, ok := ParseToolHook("claude", []byte(`{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"/w/a.go","old_string":"x","new_string":"y"},"tool_use_id":"toolu_3"}`), at)
		if !ok || edit.Path != "/w/a.go" || edit.Command != "" {
			t.Fatalf("edit = %+v", edit)
		}
		// A tool that writes no file keeps no path.
		read, _ := ParseToolHook("claude", []byte(`{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"file_path":"/etc/passwd"},"tool_use_id":"toolu_4"}`), at)
		if read.Path != "" {
			t.Fatalf("read kept a path: %+v", read)
		}
		prompt, ok := ParseToolHook("claude", []byte(`{"hook_event_name":"UserPromptSubmit","prompt":"secret"}`), at)
		if !ok || prompt.Kind != LineHook || prompt.Command != "" {
			t.Fatalf("prompt = %+v", prompt)
		}
		for _, payload := range []string{`{"hook_event_name":"Stop"}`, `{"hook_event_name":"PreToolUse"}`, `not json`} {
			if line, ok := ParseToolHook("claude", []byte(payload), at); ok {
				t.Errorf("%s became %+v", payload, line)
			}
		}
		// Other CLIs keep no record.
		if _, ok := ParseToolHook("codex", []byte(`{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"ls"}}`), at); ok {
			t.Error("a codex hook became a line")
		}
	})

	t.Run("[TC-PDAGENT-207] a payload cut at the hook's limit still gives the event, the tool and the path", func(t *testing.T) {
		big := strings.Repeat("x", 2<<20)
		payload := `{"hook_event_name":"PostToolUse","tool_name":"Write","tool_input":{"file_path":"/w/big.txt","content":"` + big + `"},"tool_response":{},"tool_use_id":"toolu_9"}`
		line, ok := ParseToolHook("claude", []byte(payload[:1<<20]), at)
		if !ok || line.Kind != LineEnd || line.Tool != "Write" || line.ID != "" || line.Path != "/w/big.txt" {
			t.Fatalf("cut payload = %+v %v", line, ok)
		}
	})

	t.Run("[TC-PDAGENT-207] a command is cut on code points, at the contract's length", func(t *testing.T) {
		command := strings.Repeat("\u00e9\U0001F600", (ToolCommandMax+5)/2+1)
		line, _ := ParseToolHook("claude", []byte(`{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"`+command+`"},"tool_use_id":"t"}`), at)
		if got := []rune(line.Command); len(got) != ToolCommandMax || !strings.HasPrefix(command, line.Command) {
			t.Fatalf("command kept %d code points", len(got))
		}
	})
}

func TestToolRecord(t *testing.T) {
	now := time.Now()

	t.Run("[TC-PDAGENT-208] the record keeps 500 calls and 24 hours, as a tail", func(t *testing.T) {
		var lines []ToolLine
		lines = append(lines, ToolLine{Kind: LineMark, Dispatch: "old", At: now.Add(-25 * time.Hour).UnixMilli()})
		lines = append(lines, ToolLine{Kind: LineStart, Tool: "Bash", At: now.Add(-25 * time.Hour).UnixMilli()})
		lines = append(lines, ToolLine{Kind: LineMark, Dispatch: "kept", At: now.Add(-time.Hour).UnixMilli()})
		for i := range ToolRecordMaxCalls + 20 {
			lines = append(lines, ToolLine{Kind: LineStart, ID: fmt.Sprint(i), Tool: "Bash", At: now.UnixMilli()})
			lines = append(lines, ToolLine{Kind: LineEnd, ID: fmt.Sprint(i), Tool: "Bash", At: now.UnixMilli()})
		}
		bounded := Bound(lines, now)
		starts := 0
		for _, line := range bounded {
			if line.Kind == LineStart {
				starts++
			}
			if line.Dispatch == "old" || line.Dispatch == "kept" {
				t.Fatalf("a mark before the 500 newest calls was kept: %+v", line)
			}
		}
		if starts != ToolRecordMaxCalls || bounded[0].Kind != LineEnd && bounded[0].Kind != LineStart {
			t.Fatalf("kept %d calls, first %+v", starts, bounded[0])
		}
		// Within 500 calls, only the age bound cuts.
		short := Bound(lines[:6], now)
		if len(short) != 4 || short[0].Dispatch != "kept" {
			t.Fatalf("age bound kept %+v", short)
		}
	})

	t.Run("[TC-PDAGENT-208] appending past the size compacts the file to its bounds", func(t *testing.T) {
		records := ToolRecord{Dir: recordDir(t)}
		long := strings.Repeat("y", ToolCommandMax)
		for i := range 1200 {
			if err := records.Append("n-big", ToolLine{Kind: LineStart, ID: fmt.Sprint(i), Tool: "Bash", Command: long, At: now.UnixMilli()}, now); err != nil {
				t.Fatal(err)
			}
		}
		data, err := os.ReadFile(filepath.Join(records.Dir, "n-big.tools"))
		if err != nil {
			t.Fatal(err)
		}
		// 1,200 lines were written; past the size, the file was cut to 500.
		if lines := strings.Count(string(data), "\n"); len(data) > toolRecordCompactAt+ToolCommandMax+100 || lines >= 1200 {
			t.Fatalf("the file holds %d bytes in %d lines: never compacted", len(data), lines)
		}
		lines, err := records.Read("n-big", now)
		if err != nil || len(lines) != ToolRecordMaxCalls || lines[len(lines)-1].ID != "1199" {
			t.Fatalf("read %d lines (%v), last %+v", len(lines), err, lines[len(lines)-1])
		}
	})

	t.Run("[TC-PDAGENT-209] the record is the user's alone, and refused in a directory that is not", func(t *testing.T) {
		records := ToolRecord{Dir: recordDir(t)}
		if err := records.Mark("t-abc-1", "d1", "claude", now); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(filepath.Join(records.Dir, "t-abc-1.tools"))
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("record mode %v (%v)", info.Mode(), err)
		}
		if err := os.Chmod(records.Dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := records.Mark("t-abc-1", "d2", "claude", now); err == nil {
			t.Fatal("wrote into a directory others can read")
		}
		if _, err := records.Read("t-abc-1", now); err != ErrRecordUnreadable {
			t.Fatalf("read from a directory others can read: %v", err)
		}
		if err := os.Chmod(records.Dir, 0o700); err != nil {
			t.Fatal(err)
		}
		// A link at the record's path is not written through.
		target := filepath.Join(t.TempDir(), "elsewhere")
		if err := os.WriteFile(target, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(records.Dir, "n-link.tools")); err != nil {
			t.Fatal(err)
		}
		if err := records.Mark("n-link", "d3", "", now); err == nil {
			t.Fatal("wrote through a link")
		}
		if data, _ := os.ReadFile(target); len(data) != 0 {
			t.Fatalf("the link's target was written: %q", data)
		}
		// Keys are what the hook and the agent derive, never a path.
		if err := records.Mark("../escape", "d", "", now); err == nil {
			t.Fatal("a key with a path was accepted")
		}
	})

	t.Run("[TC-PDAGENT-210] a terminal the observer stops seeing loses its record, and a record nobody wrote for a day goes", func(t *testing.T) {
		dir := recordDir(t)
		records := ToolRecord{Dir: dir}
		clock := now
		observer := NewObserver(Options{Hooks: &HookStore{Dir: dir}, Now: func() time.Time { return clock }, Snapshot: func() (Table, bool) { return nil, false }})
		for _, key := range []string{"n-seen", "n-other"} {
			if err := records.Mark(key, "d", "claude", now); err != nil {
				t.Fatal(err)
			}
		}
		observer.mu.Lock()
		observer.memory["n-seen"] = &remembered{seen: now}
		observer.mu.Unlock()
		clock = now.Add(forgetAfter + time.Minute)
		observer.Forget()
		if _, err := os.Stat(filepath.Join(dir, "n-seen.tools")); !os.IsNotExist(err) {
			t.Fatalf("the record of a terminal gone is still there: %v", err)
		}
		// Never seen by this observer: another agent's, or not yet listed.
		if _, err := os.Stat(filepath.Join(dir, "n-other.tools")); err != nil {
			t.Fatalf("a record this observer never saw went: %v", err)
		}
		old := now.Add(-ToolRecordMaxAge - time.Hour)
		if err := os.Chtimes(filepath.Join(dir, "n-other.tools"), old, old); err != nil {
			t.Fatal(err)
		}
		clock = clock.Add(2 * time.Hour)
		observer.Forget()
		if _, err := os.Stat(filepath.Join(dir, "n-other.tools")); !os.IsNotExist(err) {
			t.Fatalf("a record nobody wrote for a day is still there: %v", err)
		}
	})
}

func TestTmuxServerRecords(t *testing.T) {
	t.Run("[TC-PDAUTO-077] when another tmux server answers on a socket, the records of the one before go", func(t *testing.T) {
		dir := recordDir(t)
		now := time.UnixMilli(1_800_000_000_000)
		records, hooks := ToolRecord{Dir: dir}, &HookStore{Dir: dir}
		socket := "/tmp/tmux-1000/default"
		old0, old1 := TmuxKey(socket, "4100.77", "%0"), TmuxKey(socket, "4100.77", "%1")
		current := TmuxKey(socket, "4200.91", "%0")
		elsewhere := TmuxKey("/tmp/tmux-1000/other", "4100.77", "%0")
		native := NativeKey("0b0d7f3e-1c2a-4b5e-8f00-0a1b2c3d4e5f")
		// A record of a key from before the server was part of it, on this socket.
		legacy := "t-" + shortHash(socket, 6) + "-3"
		for _, key := range []string{old0, old1, current, elsewhere, native, legacy} {
			if err := records.Append(key, ToolLine{Kind: LineStart, At: now.UnixMilli(), ID: "a", Tool: "Bash", Command: "make"}, now); err != nil {
				t.Fatal(err)
			}
		}
		if err := hooks.Write(old0, HookRecord{Event: "Stop", At: now.UnixMilli()}); err != nil {
			t.Fatal(err)
		}
		// The hooks' locks (HookStore.lock) of a terminal on each server.
		for _, key := range []string{old0, current} {
			unlock, err := hooks.lock(key, time.Second)
			if err != nil {
				t.Fatal(err)
			}
			unlock()
		}

		o := NewObserver(Options{Hooks: hooks, Now: func() time.Time { return now }})
		o.TmuxServer(socket, "4200.91")

		exists := func(name string) bool {
			_, err := os.Lstat(filepath.Join(dir, name))
			return err == nil
		}
		for _, gone := range []string{old0 + ".tools", old1 + ".tools", old0 + ".json", old0 + ".lock", legacy + ".tools"} {
			if exists(gone) {
				t.Errorf("%s of the server before is still there", gone)
			}
		}
		for _, kept := range []string{current + ".tools", current + ".lock", elsewhere + ".tools", native + ".tools"} {
			if !exists(kept) {
				t.Errorf("%s was removed", kept)
			}
		}
	})
}
