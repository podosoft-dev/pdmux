//go:build linux || darwin

package agent

import (
	"context"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestConversationSession(t *testing.T) {
	t.Run("[TC-PDCOORD-223] the local peer and session birth guard a probe and its answer", func(t *testing.T) {
		found := tmuxSession("$3")
		found.CreatedAt = 124
		h, path := localHarness(t, waitFor, found)
		c := protocol.LocalConversation{Provider: "claude", Role: "user", ConversationID: new("s1"), EventID: "e1", CreatedAt: new(int64(1))}
		q := local.Request{Op: "conversationProbe", Conversation: &c}
		answer := ask(path, q)
		waitUntil(t, "the probe", func() bool { return len(localFrames(h)) == 1 })
		frame := localFrames(h)[0].Local
		if frame.Conversation == nil || *frame.Conversation.CreatedAt != 124 || frame.Conversation.Text != nil {
			t.Fatal("probe did not identify session")
		}
		h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{RequestID: frame.RequestID, Op: q.Op, Code: "ok", Conversation: &protocol.LocalConversationResult{ID: testHostID}}})
		if r := <-answer; r.Conversation == nil || r.Conversation.ID != testHostID {
			t.Fatal("missing grant")
		}
		c.Text = new(strings.Repeat("<", 65536))
		c.ID = new(testHostID)
		if r := <-ask(path, q); r.Code != local.CodeRequestInvalid {
			t.Fatal("probe with text")
		}
		q.Op = "conversationAppend"
		c.Role = "assistant"
		if r := <-ask(path, q); r.Code != local.CodeRequestInvalid {
			t.Fatal("grant applied to another role")
		}
		c.Role = "user"
		answer = ask(path, q)
		waitUntil(t, "the append", func() bool { return len(localFrames(h)) == 2 })
		frame = localFrames(h)[1].Local
		if *frame.Conversation.Text != *c.Text {
			t.Fatal("truncated text")
		}
		h.session.send(&protocol.LocalResultFrame{Result: protocol.AgentLocalResult{RequestID: frame.RequestID, Op: q.Op, Code: "ok"}})
		if r := <-answer; r.Code != "ok" {
			t.Fatal(r.Code)
		}
		if r := <-ask(path, q); r.Code != local.CodeRequestInvalid {
			t.Fatal("grant used twice")
		}
	})
}

func TestConversationDispatch(t *testing.T) {
	t.Run("[TC-PDCOORD-223] every write checks the CLI and its conversation", func(t *testing.T) {
		ctx := context.Background()
		cmd := protocol.AgentDispatch{Action: "send", Text: "hello", ExpectedProfile: new("claude"), ExpectedCliID: new("s1")}
		for _, profile := range []string{"claude", "codex"} {
			seen := at("idle", profile)
			if profile == "codex" {
				seen.activity.Conversation = &protocol.MuxConversation{ID: "s1"}
			}
			target := &scripted{looks: []dispatchLook{seen}}
			if _, err := quick().run(ctx, target, cmd); err == nil || err.Error() != "CONVERSATION_CHANGED" || target.written != 0 {
				t.Fatalf("wrong CLI: %v", err)
			}
		}
	})
}

func TestConversationStart(t *testing.T) {
	t.Run("[TC-PDCOORD-228] only a chat launch asks Codex to run without its shared server", func(t *testing.T) {
		for _, chat := range []bool{true, false} {
			session := &scripted{looks: []dispatchLook{at("shell", ""), at("shell", ""), at("idle", "codex")}}
			command := protocol.AgentDispatch{Action: "start", Program: new("codex"), PermissionMode: "default"}
			if chat {
				command.ExpectedProfile = command.Program
			}
			_, err := quick().run(context.Background(), session, command)
			codeIs(t, err, "ok")
			if strings.Contains(session.writes[0], "--no-daemon") != chat {
				t.Fatalf("unexpected launch %q", session.writes)
			}
		}
	})
}
