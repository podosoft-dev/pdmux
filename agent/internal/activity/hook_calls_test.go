package activity

import (
	"encoding/json"
	"path/filepath"
	"runtime"
	"testing"
)

// The sequences below are the ones Claude Code 2.1.347 sent on 2026-12-15 for
// two Bash calls in one message (hook_calls.go), with the commands shortened.
func TestParallelCalls(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no activity records on Windows")
	}
	type event = map[string]any
	bash := func(name, id, command string, extra event) string {
		payload := event{"hook_event_name": name, "tool_name": "Bash", "permission_mode": "default",
			"tool_input": event{"command": command, "description": "Run " + command}}
		if id != "" {
			payload["tool_use_id"] = id
		}
		for k, v := range extra {
			payload[k] = v
		}
		data, _ := json.Marshal(payload)
		return string(data)
	}
	pre := func(id, command string) string { return bash("PreToolUse", id, command, nil) }
	asks := func(command string) string { return bash("PermissionRequest", "", command, nil) }
	post := func(id, command string) string {
		return bash("PostToolUse", id, command, event{"tool_response": event{"stdout": "ok"}})
	}
	notify := `{"hook_event_name":"Notification","notification_type":"permission_prompt","message":"Claude needs your permission to use Bash"}`
	newStore := func(t *testing.T) func(payloads ...string) HookRecord {
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		return func(payloads ...string) HookRecord {
			t.Helper()
			for _, payload := range payloads {
				update, ok := ParseHook("claude", []byte(payload))
				if !ok {
					t.Fatalf("not read: %s", payload)
				}
				if err := store.Apply("n-p", "claude", update, 700, 1); err != nil {
					t.Fatal(err)
				}
			}
			record, ok := store.Read("n-p")
			if !ok {
				t.Fatal("no record")
			}
			return record
		}
	}
	occurrence := func(t *testing.T, record HookRecord, text string) string {
		t.Helper()
		if record.State != StateWaiting || record.Ask == nil || record.Ask.Text != text || record.Ask.ID == nil {
			t.Fatalf("want waiting on %q, got %s %+v", text, record.State, record.Ask)
		}
		return *record.Ask.ID
	}
	ended := func(t *testing.T, record HookRecord, why string) {
		t.Helper()
		if record.Ask != nil || record.State == StateWaiting || len(record.Queued) > 0 {
			t.Fatalf("%s: the question is still held: %s %+v queued %d", why, record.State, record.Ask, len(record.Queued))
		}
	}

	t.Run("[TC-PDAUTO-103] another call starting and ending leaves the question and the waiting state", func(t *testing.T) {
		apply := newStore(t)
		apply(`{"hook_event_name":"UserPromptSubmit","prompt":"two calls"}`)
		id := occurrence(t, apply(pre("tu-a", "cat ../a.txt"), asks("cat ../a.txt")), "cat ../a.txt")
		for _, step := range []string{pre("tu-b", "git log -1"), post("tu-b", "git log -1"), notify,
			bash("PostToolUseFailure", "tu-c", "false", event{"error": "exit 1"}), `{"hook_event_name":"PostToolBatch"}`} {
			if got := occurrence(t, apply(step), "cat ../a.txt"); got != id {
				t.Fatalf("after %s the question became another occurrence", step)
			}
		}
		// A subagent's call (agent_id) is another call too, and so is a question's.
		sub := event{"agent_id": "a1", "agent_type": "general-purpose"}
		if got := occurrence(t, apply(bash("PreToolUse", "tu-s", "./test.sh", sub), bash("PostToolUse", "tu-s", "./test.sh", sub)), "cat ../a.txt"); got != id {
			t.Fatal("a subagent's call changed the question")
		}
		question := apply(`{"hook_event_name":"PreToolUse","tool_name":"AskUserQuestion","tool_use_id":"tu-q","tool_input":{"questions":[{"question":"Which?","options":[{"label":"x"}]}]}}`)
		if got := occurrence(t, question, "cat ../a.txt"); got != id || len(question.Queued) != 1 {
			t.Fatalf("a question of another call replaced the open one, or was lost: queued %d", len(question.Queued))
		}
	})

	t.Run("[TC-PDAUTO-103] a question (AskUserQuestion) stays while another call runs", func(t *testing.T) {
		apply := newStore(t)
		q := `{"tool_name":"AskUserQuestion","tool_input":{"questions":[{"question":"Which name?","options":[{"label":"sum"}]}]}}`
		first := apply(`{"hook_event_name":"PreToolUse","tool_use_id":"tu-q",`+q[1:], `{"hook_event_name":"PermissionRequest",`+q[1:])
		id := occurrence(t, first, "Which name?")
		if got := occurrence(t, apply(pre("tu-b", "ls"), post("tu-b", "ls")), "Which name?"); got != id {
			t.Fatal("another call changed the question")
		}
		ended(t, apply(`{"hook_event_name":"PostToolUse","tool_use_id":"tu-q",`+q[1:]), "answered")
	})

	t.Run("[TC-PDAUTO-104] the question ends with its own result, a new prompt, the turn's end and an interrupt", func(t *testing.T) {
		open := func(apply func(...string) HookRecord) {
			occurrence(t, apply(`{"hook_event_name":"UserPromptSubmit","prompt":"go"}`, pre("tu-a", "cat ../a.txt"), asks("cat ../a.txt"), pre("tu-b", "ls"), post("tu-b", "ls")), "cat ../a.txt")
		}
		for name, end := range map[string]string{
			// Answered (in the terminal or through pdmux): the call's own result.
			"its result":  post("tu-a", "cat ../a.txt"),
			"its failure": bash("PostToolUseFailure", "tu-a", "cat ../a.txt", event{"error": "denied"}),
			// Refused by Escape or by the No row: no event at all (measured); the words that follow are a prompt.
			"refused, then words": `{"hook_event_name":"UserPromptSubmit","prompt":"Refused: do not read it"}`,
			"the turn's end":      `{"hook_event_name":"Stop"}`,
			"an interrupt":        `{"hook_event_name":"Interrupt"}`,
		} {
			apply := newStore(t)
			open(apply)
			record := apply(end)
			ended(t, record, name)
			if len(record.AskCalls) > 0 {
				t.Fatalf("%s: the ask's calls stayed: %v", name, record.AskCalls)
			}
		}
	})

	t.Run("[TC-PDAUTO-104] with two calls of the same command, the question stays until both ended, as a new occurrence", func(t *testing.T) {
		apply := newStore(t)
		first := occurrence(t, apply(pre("tu-1", "cat ../a.txt"), pre("tu-2", "cat ../a.txt"), asks("cat ../a.txt")), "cat ../a.txt")
		// Which of the two was answered cannot be told: still open, read again.
		second := occurrence(t, apply(post("tu-1", "cat ../a.txt")), "cat ../a.txt")
		if second == first {
			t.Fatal("the question kept its occurrence: an answer on its way would be pressed on the other call's dialog")
		}
		ended(t, apply(post("tu-2", "cat ../a.txt")), "both ended")
	})

	t.Run("[TC-PDAUTO-105] calls that ask in turn: the next question is recorded after the earlier one is answered", func(t *testing.T) {
		apply := newStore(t)
		// Both ask before either is answered; the screen shows the earlier (`1 of 2`).
		earlier := occurrence(t, apply(pre("tu-a", "cat ../a.txt"), asks("cat ../a.txt"), pre("tu-b", "cat ../b.txt"), asks("cat ../b.txt"), notify), "cat ../a.txt")
		// Answered: PostToolUse of the earlier, and the second dialog (`2 of 2`) with no event of its own.
		later := occurrence(t, apply(post("tu-a", "cat ../a.txt")), "cat ../b.txt")
		if later == earlier {
			t.Fatal("the next question took the earlier one's occurrence: the earlier answer would go to it")
		}
		ended(t, apply(post("tu-b", "cat ../b.txt"), `{"hook_event_name":"PostToolBatch"}`), "both answered")
		// Asked one after the other (a call that runs only once the earlier ended): the same.
		apply = newStore(t)
		earlier = occurrence(t, apply(pre("tu-c", "./test.sh"), asks("./test.sh")), "./test.sh")
		later = occurrence(t, apply(post("tu-c", "./test.sh"), pre("tu-d", "./calc.sh"), asks("./calc.sh")), "./calc.sh")
		if later == earlier {
			t.Fatal("the next question took the earlier one's occurrence")
		}
	})
}
