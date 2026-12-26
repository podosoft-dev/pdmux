package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestHookConversation(t *testing.T) {
	t.Run("[TC-PDCOORD-222] only the main prompt and final answer follow a grant", func(t *testing.T) {
		t.Setenv("HOME", t.TempDir())
		oldPID, oldDetached := hookCLIProcess, hookCLIDetached
		t.Cleanup(func() { hookCLIProcess, hookCLIDetached = oldPID, oldDetached })
		hookCLIProcess = func(string) (int, bool) { return 81234, true }
		hookCLIDetached = func(int) bool { return false }
		const id = "11111111-1111-4111-8111-111111111111"
		var requests []local.Request
		var grant bool
		var out bytes.Buffer
		deps := Deps{Env: map[string]string{"PDMUX_SESSION_ID": id}, Stdout: &out, Stderr: &out, LocalAsk: func(ctx context.Context, path string, r local.Request) (local.Response, error) {
			if r.Conversation == nil {
				return local.Response{}, nil
			}
			if r.Op == local.OpConversationReport { // as an agent from before it
				return local.Refuse(local.CodeRequestInvalid, ""), nil
			}
			requests = append(requests, r)
			if !grant {
				return local.Response{}, nil
			}
			return local.Response{Code: "ok", Conversation: &protocol.LocalConversationResult{ID: id}, Session: &protocol.LocalSession{Backend: "native", SessionID: new(id)}}, nil
		}}
		run := func(provider, fields string) {
			requests = nil
			deps.Stdin = strings.NewReader(`{"session_id":"session1",` + fields + `}`)
			if code := commandHook(context.Background(), []string{provider}, deps); code != 0 || out.Len() > 0 {
				t.Fatal("hook changed the CLI")
			}
		}
		prompt := `"hook_event_name":"UserPromptSubmit","prompt":"private"`
		stop := `"hook_event_name":"Stop","last_assistant_message":"private"`
		for _, fields := range []string{prompt + `,"agent_id":"sub"`, stop + `,"agent_id":"sub"`, `"hook_event_name":"UserPromptSubmit","prompt":"<task-notification>hidden"`, `"hook_event_name":"StopFailure","last_assistant_message":"private"`} {
			run("claude", fields)
			if len(requests) != 0 {
				t.Fatal("not a main conversation turn")
			}
		}
		run("codex", prompt)
		if len(requests) != 1 || requests[0].Conversation.Text != nil {
			t.Fatal("unapproved text")
		}
		grant = true
		// As the real plugin tells them: an answer says it is not on the screen.
		plugin := opencodeSays(t, "private", "private")
		for _, provider := range []string{"codex", "claude", "opencode"} {
			if provider == "opencode" && plugin == nil {
				continue // no plugin to run here
			}
			for role, fields := range map[string]string{"user": prompt, "assistant": stop} {
				if provider == "opencode" {
					requests = nil
					deps.Stdin = strings.NewReader(plugin[map[string]string{"user": "m1", "assistant": "a"}[role]])
					if code := commandHook(context.Background(), []string{provider}, deps); code != 0 || out.Len() > 0 {
						t.Fatal("hook changed the CLI")
					}
				} else {
					run(provider, fields)
				}
				if len(requests) != 2 || requests[0].Op != "conversationProbe" || requests[1].Op != "conversationAppend" {
					t.Fatal(provider, role, "missing request")
				}
				a, b := requests[0].Conversation, requests[1].Conversation
				if a.Text != nil || a.ID != nil || a.EventID == "" || a.EventID != b.EventID || a.Provider != provider || b.Role != role || *b.Text != "private" || *b.ID != id {
					t.Fatal("wrong event")
				}
			}
		}
		record, _ := (&activity.HookStore{Dir: activity.DefaultHookDir()}).Read(activity.NativeKey(id))
		data, _ := json.Marshal(record)
		if record.State != "idle" || bytes.Contains(data, []byte("private")) {
			t.Fatal("hook state lost or text persisted")
		}
		woken, _ := json.Marshal(local.NoteSentence(1, "x"))
		run("codex", `"hook_event_name":"UserPromptSubmit","prompt":`+string(woken))
		if len(requests) != 2 || *requests[1].Conversation.Text != local.NoteSentence(1, "x") {
			t.Fatal("what pdmux typed is missing in the conversation")
		}
	})
}
