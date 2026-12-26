package activity

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// conversationValues is testdata/conversation-values.json, which the protocol
// package's test reads too.
type conversationValues struct {
	IDs         []conversationValue `json:"ids"`
	Transcripts []conversationValue `json:"transcripts"`
}

type conversationValue struct {
	Value string `json:"value"`
	Agent bool   `json:"agent"`
	Why   string `json:"why"`
}

func readConversationValues(t *testing.T) conversationValues {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "conversation-values.json"))
	if err != nil {
		t.Fatal(err)
	}
	var values conversationValues
	if err := json.Unmarshal(data, &values); err != nil {
		t.Fatal(err)
	}
	if len(values.IDs) == 0 || len(values.Transcripts) == 0 {
		t.Fatal("an empty table")
	}
	return values
}

const (
	conversationA = "42a96f94-adb9-43c7-a3d5-9a4d811e2940"
	conversationB = "7c1d0e55-0b1a-4f43-9a51-2f0b6c3e9d10"
)

func transcriptFor(id string) string {
	return "/home/u/.claude/projects/-work-proj/" + id + ".jsonl"
}

// claudePayload is a hook payload with the keys Claude Code 2.1.346 sends with
// every event (session_id, transcript_path, cwd, hook_event_name).
func claudePayload(event, id string, extra map[string]any) []byte {
	return claudePayloadAt(event, id, transcriptFor(id), extra)
}

// claudePayloadAt is claudePayload with its transcript at path.
func claudePayloadAt(event, id, path string, extra map[string]any) []byte {
	payload := map[string]any{"hook_event_name": event, "session_id": id, "transcript_path": path, "cwd": "/work/proj"}
	for key, value := range extra {
		payload[key] = value
	}
	data, _ := json.Marshal(payload)
	return data
}

func TestConversationOfHooks(t *testing.T) {
	t.Run("[TC-PDAGENT-256] every Claude Code and Codex event names its conversation, opencode's none", func(t *testing.T) {
		events := []struct {
			event string
			extra map[string]any
		}{
			{"SessionStart", map[string]any{"source": "startup"}},
			{"UserPromptSubmit", map[string]any{"prompt": "hi", "prompt_id": "p-1"}},
			{"PreToolUse", map[string]any{"tool_name": "Bash", "tool_input": map[string]any{"command": "ls"}}},
			{"PostToolUse", map[string]any{"tool_name": "Bash"}},
			{"Stop", nil},
			{"Notification", map[string]any{"notification_type": "idle_prompt"}},
		}
		for _, adapter := range []string{"claude", "codex"} {
			for _, e := range events {
				update, ok := ParseHook(adapter, claudePayload(e.event, conversationA, e.extra))
				if !ok || update.Conversation != conversationA || update.ConversationTranscript != transcriptFor(conversationA) {
					t.Fatalf("%s %s: ok=%v %q %q", adapter, e.event, ok, update.Conversation, update.ConversationTranscript)
				}
			}
		}
		// Codex's notify program names the thread, with no transcript.
		update, ok := ParseHook("codex", []byte(`{"type":"agent-turn-complete","thread-id":"019b2c1e-thread","turn-id":"1"}`))
		if !ok || update.Conversation != "019b2c1e-thread" || update.ConversationTranscript != "" {
			t.Fatalf("codex notify: ok=%v %+v", ok, update)
		}
		// A payload without one, and opencode's plugin, name none.
		update, _ = ParseHook("claude", []byte(`{"hook_event_name":"Stop"}`))
		if update.Conversation != "" || update.ConversationTranscript != "" {
			t.Fatalf("no session_id: %+v", update)
		}
		update, _ = ParseHook("opencode", []byte(`{"event":"session.idle","state":"idle","session_id":"`+conversationA+`"}`))
		if update.Conversation != "" {
			t.Fatalf("opencode: %+v", update)
		}
	})

	t.Run("[TC-PDCOORD-343] only an event that says what is on the screen says when, and one of another conversation takes that back", func(t *testing.T) {
		message := func(id, screen string) string {
			return `{"event":"conversation.message","state":"idle","primary":true` + screen + `,"session_id":"` + id + `"}`
		}
		const on, off = `,"on_screen":true`, `,"on_screen":false`
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		at := int64(0)
		tell := func(adapter, payload string, stamp int64) HookRecord {
			t.Helper()
			update, ok := ParseHook(adapter, []byte(payload))
			if !ok {
				t.Fatalf("not taken: %s", payload)
			}
			at++
			if err := store.ApplyAt("n-x", adapter, update, 600, at, stamp); err != nil {
				t.Fatal(err)
			}
			record, _ := store.Read("n-x")
			return record
		}
		for n, step := range []struct {
			payload, conversation string
			at                    int64
		}{
			{message("ses_a", on), "ses_a", 1},
			{`{"event":"session.idle","state":"idle","session_id":"ses_a"}`, "ses_a", 1},
			{message("ses_a", off), "ses_a", 1},
			{message("ses_a", ""), "ses_a", 1}, // a plugin from before this
			{message("ses_b", on), "ses_b", 5},
			{message("ses_a", off), "ses_b", 5}, // the answer of the one that was left
			{message("ses_c", ""), "ses_c", 0},
			{message("ses_c", on), "ses_c", 8},
		} {
			if got := tell("opencode", step.payload, Stamp()); got.Conversation != step.conversation || got.ConversationAt != step.at {
				t.Errorf("step %d: %s at %d, want %s at %d", n+1, got.Conversation, got.ConversationAt, step.conversation, step.at)
			}
		}
		// Its hook ran before the latest one's and came to the record after it.
		if got := tell("opencode", message("ses_d", on), 1); got.Conversation != "ses_d" || got.ConversationAt != 9 {
			t.Errorf("late: %s at %d", got.Conversation, got.ConversationAt)
		}
		if got := tell("codex", string(claudePayload("Stop", conversationA, nil)), Stamp()); got.Conversation != conversationA || got.ConversationAt != 10 {
			t.Errorf("codex: %s at %d", got.Conversation, got.ConversationAt)
		}
	})

	t.Run("[TC-PDAGENT-256] keeps exactly the ids and paths the shared table marks, and a path only with its id", func(t *testing.T) {
		values := readConversationValues(t)
		for _, c := range values.IDs {
			update, _ := ParseHook("claude", claudePayload("Stop", c.Value, nil))
			if kept := update.Conversation == c.Value && c.Value != ""; kept != c.Agent {
				t.Errorf("id %q (%s): kept %v, want %v", c.Value, c.Why, kept, c.Agent)
			}
			if !c.Agent && update.ConversationTranscript != "" {
				t.Errorf("id %q (%s) left out, its path kept", c.Value, c.Why)
			}
		}
		for _, c := range values.Transcripts {
			payload, _ := json.Marshal(map[string]any{"hook_event_name": "Stop", "session_id": conversationA, "transcript_path": c.Value})
			update, _ := ParseHook("claude", payload)
			if kept := update.ConversationTranscript == c.Value && c.Value != ""; kept != c.Agent {
				t.Errorf("path %q (%s): kept %v, want %v", c.Value, c.Why, kept, c.Agent)
			}
			if update.Conversation != conversationA {
				t.Errorf("path %q (%s) took the id with it", c.Value, c.Why)
			}
		}
		// Bytes that are not UTF-8 cannot be in the JSON table.
		if got := conversationTranscriptOf("/a/\xff.jsonl"); got != "" {
			t.Errorf("not UTF-8: kept %q", got)
		}
	})
}

func TestConversationRecord(t *testing.T) {
	t.Run("[TC-PDAGENT-257] the latest conversation of the process stands, a new one replaces it, a new process starts without", func(t *testing.T) {
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		apply := func(payload []byte, pid int, at int64) HookRecord {
			t.Helper()
			update, ok := ParseHook("claude", payload)
			if !ok {
				t.Fatalf("not an event: %s", payload)
			}
			if err := store.Apply("t-1", "claude", update, pid, at); err != nil {
				t.Fatal(err)
			}
			record, _ := store.Read("t-1")
			return record
		}
		record := apply(claudePayload("SessionStart", conversationA, map[string]any{"source": "startup"}), 600, 1)
		if record.Conversation != conversationA || record.ConversationTranscript != transcriptFor(conversationA) {
			t.Fatalf("start: %+v", record)
		}
		// An event that names none keeps it.
		record = apply([]byte(`{"hook_event_name":"UserPromptSubmit","prompt":"hi"}`), 600, 2)
		if record.Conversation != conversationA || record.ConversationTranscript != transcriptFor(conversationA) {
			t.Fatalf("an event without one: %+v", record)
		}
		// `/clear` starts a new conversation: SessionStart names it.
		record = apply(claudePayload("SessionStart", conversationB, map[string]any{"source": "clear"}), 600, 3)
		if record.Conversation != conversationB || record.ConversationTranscript != transcriptFor(conversationB) {
			t.Fatalf("after /clear: %+v", record)
		}
		// A new conversation whose path is not usable does not keep the old path.
		odd, _ := json.Marshal(map[string]any{"hook_event_name": "Stop", "session_id": conversationA, "transcript_path": "relative.jsonl"})
		record = apply(odd, 600, 4)
		if record.Conversation != conversationA || record.ConversationTranscript != "" {
			t.Fatalf("a new id with an unusable path: %+v", record)
		}
		// Another process of the terminal starts with nothing of the last one's.
		record = apply([]byte(`{"hook_event_name":"Stop"}`), 700, 5)
		if record.Conversation != "" || record.ConversationTranscript != "" {
			t.Fatalf("a new process: %+v", record)
		}
	})
}

func TestConversationActivity(t *testing.T) {
	shell := Proc{PID: 100, PPID: 1, PGID: 100, TPGID: 600, Comm: "zsh"}
	claude := Proc{PID: 600, PPID: 100, PGID: 600, TPGID: 600, Comm: "claude"}
	shell2 := Proc{PID: 200, PPID: 1, PGID: 200, TPGID: 800, Comm: "zsh"}
	claude2 := Proc{PID: 800, PPID: 200, PGID: 800, TPGID: 800, Comm: "claude"}
	screen := func() (Screen, bool) { return Screen{Lines: []string{"compacting the conversation"}}, true }
	// root stands for ~/.claude/projects: where a transcript path may point.
	setup := func(t *testing.T) (*Observer, *HookStore, string) {
		table := fakeTable{procs: []Proc{shell, claude, shell2, claude2}}
		clock := time.Unix(1_784_000_100, 0)
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		root := filepath.Join(t.TempDir(), "projects")
		if err := os.MkdirAll(root, 0o700); err != nil {
			t.Fatal(err)
		}
		observer := NewObserver(Options{Snapshot: table.snapshot, Hooks: store, Now: func() time.Time { return clock }, TranscriptRoots: []string{root}})
		return observer, store, root
	}
	apply := func(t *testing.T, store *HookStore, key string, pid int, payload []byte) {
		t.Helper()
		update, _ := ParseHook("claude", payload)
		if err := store.Apply(key, "claude", update, pid, time.Unix(1_784_000_100, 0).UnixMilli()); err != nil {
			t.Fatal(err)
		}
	}
	// written puts a transcript at path, as the CLI writes it.
	written := func(t *testing.T, path string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	frame := func(t *testing.T, observer *Observer, key string, shellPID int) string {
		t.Helper()
		data, err := json.Marshal(observer.Begin().Observe(Target{Key: key, ShellPID: shellPID, Screen: screen}))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}

	t.Run("[TC-PDAGENT-258] each terminal's activity names its own CLI's conversation, also when two sessions share a name", func(t *testing.T) {
		observer, store, root := setup(t)
		at := func(id string) string { return filepath.Join(root, "-work-proj", id+".jsonl") }
		for _, id := range []string{conversationA, conversationB} {
			written(t, at(id))
		}
		// A native session and a tmux session both called "work": their keys differ.
		native, tmux := NativeKey("0b7c9d3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f"), TmuxKey("/tmp/tmux-1000/default", "4242", "%7")
		apply(t, store, native, 600, claudePayloadAt("SessionStart", conversationA, at(conversationA), nil))
		apply(t, store, tmux, 800, claudePayloadAt("SessionStart", conversationB, at(conversationB), nil))
		a, b := frame(t, observer, native, 100), frame(t, observer, tmux, 200)
		wantA := `"conversation":{"id":"` + conversationA + `","transcript":"` + at(conversationA) + `"}`
		wantB := `"conversation":{"id":"` + conversationB + `","transcript":"` + at(conversationB) + `"}`
		if !strings.Contains(a, wantA) || strings.Contains(a, conversationB) || !strings.Contains(b, wantB) || strings.Contains(b, conversationA) {
			t.Fatalf("native %s\ntmux %s", a, b)
		}
		// The CLI starts a new conversation: the next look names it.
		apply(t, store, native, 600, claudePayload("SessionStart", conversationB, map[string]any{"source": "clear"}))
		if got := frame(t, observer, native, 100); !strings.Contains(got, `"id":"`+conversationB+`"`) {
			t.Fatalf("after /clear: %s", got)
		}
	})

	t.Run("[TC-PDAGENT-259] no conversation without a hook record of this process, and none the contract would refuse", func(t *testing.T) {
		observer, store, root := setup(t)
		// No hooks installed: no record, no key.
		if got := frame(t, observer, "n-none", 100); strings.Contains(got, "conversation") || !strings.Contains(got, `"profile":"claude"`) {
			t.Fatalf("no record: %s", got)
		}
		// A record of another process (an earlier CLI in the terminal) is not this one's.
		apply(t, store, "n-old", 999, claudePayload("SessionStart", conversationA, nil))
		if got := frame(t, observer, "n-old", 100); strings.Contains(got, "conversation") {
			t.Fatalf("another process's record: %s", got)
		}
		// A record changed in the state folder after the hook wrote it is checked again.
		for _, c := range []struct {
			id, transcript, want string
		}{
			{"-rf", filepath.Join(root, "t.jsonl"), ""},
			{conversationA, "/a\x1b[31mb.jsonl", `"conversation":{"id":"` + conversationA + `"}`},
			{conversationA, "relative.jsonl", `"conversation":{"id":"` + conversationA + `"}`},
		} {
			if err := store.Write("n-edit", HookRecord{Adapter: "claude", State: StateIdle, Event: "Stop", At: 1, PID: 600, Conversation: c.id, ConversationTranscript: c.transcript}); err != nil {
				t.Fatal(err)
			}
			got := frame(t, observer, "n-edit", 100)
			if c.want == "" && strings.Contains(got, "conversation") || c.want != "" && !strings.Contains(got, c.want) {
				t.Fatalf("%q %q: %s", c.id, c.transcript, got)
			}
		}
	})

	t.Run("[TC-PDAGENT-308] a transcript path goes out only from the CLI's own folder, as the agent user's own file and not a link", func(t *testing.T) {
		observer, store, root := setup(t)
		work := filepath.Join(root, "-work")
		if err := os.MkdirAll(work, 0o700); err != nil {
			t.Fatal(err)
		}
		elsewhere := t.TempDir()
		outside := filepath.Join(elsewhere, "secret.jsonl")
		own := filepath.Join(work, "own.jsonl")
		for _, file := range []string{outside, own} {
			if err := os.WriteFile(file, []byte("{}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		link := filepath.Join(work, "link.jsonl")
		folderLink := filepath.Join(root, "elsewhere")
		if err := os.Symlink(outside, link); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(elsewhere, folderLink); err != nil {
			t.Fatal(err)
		}
		linkInside := filepath.Join(work, "again.jsonl")
		if err := os.Symlink(own, linkInside); err != nil {
			t.Fatal(err)
		}
		report := func(key, path string) string {
			t.Helper()
			if err := store.Write(key, HookRecord{Adapter: "claude", State: StateIdle, Event: "Stop", At: 1, PID: 600, Conversation: conversationA, ConversationTranscript: path}); err != nil {
				t.Fatal(err)
			}
			got := frame(t, observer, key, 100)
			if !strings.Contains(got, `"id":"`+conversationA+`"`) {
				t.Fatalf("%s lost the id: %s", path, got)
			}
			return got
		}
		for i, c := range []struct {
			path string
			kept bool
			why  string
		}{
			{own, true, "the user's own transcript in the CLI's folder"},
			{filepath.Join(work, "later.jsonl"), false, "not written yet, in the CLI's folder: the id goes out alone until it is"},
			{outside, false, "a file outside the CLI's folder"},
			{"/etc/shadow", false, "another user's file outside it"},
			{link, false, "a link in the CLI's folder to a file outside"},
			{linkInside, false, "a link, even to a transcript in the CLI's folder"},
			{filepath.Join(folderLink, "secret.jsonl"), false, "a folder link out of the CLI's folder"},
			{work + "/../../" + filepath.Base(elsewhere) + "/secret.jsonl", false, "a .. part"},
			{filepath.Join(elsewhere, "new", "later.jsonl"), false, "not written yet, outside the CLI's folder"},
		} {
			got := report("n-path"+string(rune('a'+i)), c.path)
			if kept := strings.Contains(got, `"transcript":`); kept != c.kept {
				t.Errorf("%s (%s): reported %v, want %v: %s", c.path, c.why, kept, c.kept, got)
			}
		}
		// The same files, judged as if the agent ran as another user: its own
		// transcript is somebody else's file.
		observer.transcripts = &transcriptChecks{uid: os.Getuid() + 1}
		for _, path := range []string{own} {
			if got := report("n-other", path); strings.Contains(got, `"transcript":`) {
				t.Errorf("another user's %s was reported: %s", path, got)
			}
		}
	})

}

// A record written before records said their boot is this
// boot's when it was written at or after this boot began, so an update with
// live sessions keeps a held question and the prompt marks; one written
// before is an earlier boot's; and where the start of the boot cannot be read,
// it is this boot's, as before.
func TestHookStoreUnmarkedRecordBoot(t *testing.T) {
	t.Run("[TC-PDAGENT-347] a record that names no boot is this boot's when written at or after it began, an earlier one's before", func(t *testing.T) {
		if began, ok := BootBegan(); runtime.GOOS == "linux" && (!ok || began <= 0 || began > time.Now().UnixMilli()) {
			t.Fatalf("this boot began at %d (%v)", began, ok)
		}
		const pid = 600
		began := int64(1_784_000_000_000)
		ask := &protocol.MuxAsk{Kind: "permission", Text: "Allow Bash?"}
		for _, c := range []struct {
			name     string
			at       int64
			readable bool
			kept     bool
		}{
			{"written after this boot began", began + 60_000, true, true},
			{"written as this boot began", began, true, true},
			{"written before this boot began", began - 1, true, false},
			{"the start of the boot unreadable", began - 60_000, false, true},
		} {
			store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity"), boot: func() string { return "this" }, began: func() (int64, bool) { return began, c.readable }}
			old := HookRecord{Adapter: "claude", State: StateWaiting, Event: "PermissionRequest", PID: pid, At: c.at, Seq: 9_000_000_000, Ask: ask, AskID: "tool-1",
				PromptAt: c.at, PromptTag: "task", Conversation: "c-1", ConversationTranscript: "/t/c-1.jsonl"}
			if err := store.Write("n-up", old); err != nil {
				t.Fatal(err)
			}
			// The first event of the updated agent's hook, about the same wait.
			if err := store.ApplyAt("n-up", "claude", HookUpdate{State: StateWaiting, Event: "Notification", KeepAsk: true}, pid, began+120_000, 9_500_000_000); err != nil {
				t.Fatal(err)
			}
			record, ok := store.Read("n-up")
			kept := record.Ask != nil && record.AskID == "tool-1" && record.PromptAt == c.at && record.Conversation == "c-1"
			if !ok || kept != c.kept || record.Event != "Notification" {
				t.Errorf("%s: kept %v, want %v: %+v", c.name, kept, c.kept, record)
			}
		}
	})
}
