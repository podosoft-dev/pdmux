package cli

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// hookConversation hands a prompt or a final answer to the agent, for the record of a chat.
//
// ⚠ NEVER PUT THE TEXT IN THE ACTIVITY RECORD, ANOTHER FILE, A LOG OR ON A COMMAND LINE. Beyond
// this hook it is only in the agent's memory, for 20 seconds at most (handoverLife): the agent
// tries again there, since a hook that waited for it lost what the agent was too slow for.
func hookConversation(ctx context.Context, ask LocalAsk, path, adapter string, update activity.HookUpdate, payload []byte) {
	conversation := cmp.Or(update.Said, update.Conversation)
	if ask == nil || update.Sub || conversation == "" {
		return
	}
	if update.Event != "UserPromptSubmit" && update.Event != "Stop" && update.Event != "conversation.message" {
		return
	}
	var data struct {
		Agent     string `json:"agent_id"`
		Prompt    string `json:"prompt"`
		PromptID  string `json:"prompt_id"`
		TurnID    string `json:"turn_id"`
		Last      string `json:"last_assistant_message"`
		MessageID string `json:"messageID"`
		Role      string `json:"role"`
		Text      string `json:"text"`
		Primary   bool   `json:"primary"`
	}
	if json.Unmarshal(payload, &data) != nil || data.Agent != "" {
		return
	}
	var role, text, event string
	switch {
	case adapter == "opencode" && data.Primary && update.Event == "conversation.message":
		if data.Role != "user" && data.Role != "assistant" || data.MessageID == "" {
			return
		}
		role, text, event = data.Role, data.Text, data.MessageID
	case adapter == "claude" || adapter == "codex":
		switch update.Event {
		case "UserPromptSubmit":
			if !update.Prompt && !update.Woken {
				return
			}
			role, text = "user", data.Prompt
		case "Stop":
			role, text = "assistant", data.Last
		}
		event = data.PromptID
		if event == "" {
			event = data.TurnID
		}
	}
	if strings.TrimSpace(text) == "" || strings.ContainsRune(text, 0) {
		return
	}
	units := 0
	for i, r := range text {
		units += utf16.RuneLen(r)
		if units > 65536 {
			text = text[:i]
			break
		}
	}
	// Where the CLI supplies no turn id, identical words can still be separate turns.
	if event == "" {
		event = rand.Text()
	}
	digest := sha256.Sum256([]byte(adapter + "\x00" + conversation + "\x00" + role + "\x00" + event))
	probe := protocol.LocalConversation{Provider: adapter, ConversationID: &conversation, EventID: fmt.Sprintf("%x", digest), Role: role}
	ctx, cancel := context.WithTimeout(ctx, 900*time.Millisecond)
	defer cancel()
	report := probe
	report.Text = &text
	if given, err := ask(ctx, path, local.Request{Op: local.OpConversationReport, Conversation: &report}); err != nil || given.Code != local.CodeRequestInvalid {
		return
	}
	// An agent from before that operation still runs beside this newer file.
	result, err := ask(ctx, path, local.Request{Op: "conversationProbe", Conversation: &probe})
	if err != nil || result.Code != local.CodeOK || result.Conversation == nil || !uuidShape.MatchString(result.Conversation.ID) || result.Session == nil || ctx.Err() != nil {
		return
	}
	appendText := probe
	appendText.ID = &result.Conversation.ID
	appendText.Text = &text
	_, _ = ask(ctx, path, local.Request{Op: "conversationAppend", Session: local.SessionKey(*result.Session), Conversation: &appendText})
}
