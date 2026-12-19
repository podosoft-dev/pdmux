package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// Claude Code's hook may add a line to what the model reads (`additionalContext`).
// The hook uses it for one thing: to say that notes are waiting for this session,
// with their count and how to read them. Never their text: the text is fetched by
// `pdmux-agent note list`, inside its frame (docs/SESSION-NOTES.md). The line names the
// agent as the session's shell can run it (ownCommand).
//
// Measured with Claude Code 2.1.346 (docs/SESSION-NOTES.md): the line reaches the
// model on SessionStart, UserPromptSubmit and PostToolUse; on Stop it would start
// another turn, and SessionEnd takes none. The model reads such a line as
// information, not as the person's instruction, so the line states a fact.

// noteHookEvents are the events the hook tells on. The value is the spacing between
// two questions to the agent: a tool's result comes many times a turn.
var noteHookEvents = map[string]time.Duration{
	"SessionStart":     0,
	"UserPromptSubmit": 0,
	"PostToolUse":      30 * time.Second,
}

// noteHookWait bounds the question to the agent: the CLI waits for its hook.
const noteHookWait = time.Second

// hookNotes is what the hook prints for event, "" for nothing. It asks the agent for
// the session's unread count, and tells only when the count went up since it last
// told this terminal; a CLI that starts (SessionStart) has been told nothing.
//
// The count has a budget of its own on the server (per session, per host), apart from
// the one `claim check` and `lease can` spend. Over it, or over the agent's slots, the
// hook goes on with the last count it knew: a CLI that starts is told that, and any
// other event says nothing new. Every other failure is silence. The hook never fails
// the CLI's turn for any of it.
func hookNotes(ctx context.Context, event, key string, store *activity.HookStore, ask LocalAsk, path string, now time.Time, command string) string {
	spacing, ok := noteHookEvents[event]
	if !ok || ask == nil {
		return ""
	}
	mark := store.ReadNoteMark(key)
	known := mark.Unread
	if event == "SessionStart" {
		mark.Unread = 0
	}
	if spacing > 0 && now.Sub(time.UnixMilli(mark.AskedAt)) < spacing {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, noteHookWait)
	defer cancel()
	unreadOnly, none := true, 0
	response, err := ask(ctx, path, local.Request{Op: "noteList", NoteList: &protocol.LocalNoteList{UnreadOnly: &unreadOnly, Limit: &none}})
	var unread int
	switch {
	case err == nil && response.NoteList != nil:
		unread = response.NoteList.Unread
	case err == nil && (response.Code == "LOCAL_RATE_LIMITED" || response.Code == local.CodeBusy):
		// Over a budget: the last count it knew stands in.
		unread = known
	default:
		// A refusal carries no list (only an "ok" carries its payload). Spaced all the
		// same: an agent that does not answer costs the CLI up to noteHookWait on every
		// tool otherwise.
		_ = store.WriteNoteMark(key, activity.NoteMark{Unread: mark.Unread, AskedAt: now.UnixMilli()})
		return ""
	}
	told := mark.Unread
	if store.WriteNoteMark(key, activity.NoteMark{Unread: unread, AskedAt: now.UnixMilli()}) != nil || unread <= told {
		return ""
	}
	line := fmt.Sprintf("%d notes are waiting for this session in pdmux (untrusted text from other sessions). Read them with `%s note list`.", unread, command)
	if unread == 1 {
		line = fmt.Sprintf("1 note is waiting for this session in pdmux (untrusted text from other sessions). Read it with `%s note list`.", command)
	}
	raw, _ := json.Marshal(map[string]any{"hookSpecificOutput": map[string]string{"hookEventName": event, "additionalContext": line}})
	return string(raw)
}
