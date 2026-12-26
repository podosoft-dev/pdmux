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

// codeRateLimited is the server's answer over one of its budgets.
const codeRateLimited = "LOCAL_RATE_LIMITED"

// hookNotes is what the hook prints for event, "" for nothing. It asks the agent for
// the session's unread count and the newest unread note's time, and tells when a note
// arrived since the session was last told; a CLI that starts (SessionStart) has been
// told nothing. key is the session's (activity.SessionKey).
//
// ⚠ THE COUNT ALONE DOES NOT SAY THAT A NOTE ARRIVED. A session that read the one it was
// told of, and was left another, has a count of 1 again, and the hook saw no 0 between:
// it asks at most every 30 seconds after a tool, and the read is a tool. A server older
// than the time (0.27.0) gives the count alone, and there the old rule stands: more
// unread notes than last told.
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
	known := store.ReadNoteMark(key).Timed()
	if spacing > 0 && now.Sub(time.UnixMilli(known.AskedAt)) < spacing {
		return ""
	}
	fresh := event == "SessionStart"
	ctx, cancel := context.WithTimeout(ctx, noteHookWait)
	defer cancel()
	unreadOnly, none := true, 0
	response, err := ask(ctx, path, local.Request{Op: "noteList", NoteList: &protocol.LocalNoteList{UnreadOnly: &unreadOnly, Limit: &none}})
	key = activity.SessionKeyIn(key, response.Session)
	next := activity.NoteMark{AskedAt: now.UnixMilli(), KnownAt: now.UnixMilli()}
	switch {
	case err == nil && response.NoteList != nil:
		next.Unread, next.NewestAt = response.NoteList.Unread, noteTime(response.NoteList.NewestAt)
	case err == nil && (response.Code == codeRateLimited || response.Code == local.CodeBusy):
		// Over a budget: what it last knew stands in.
		next.Unread, next.NewestAt, next.KnownAt = known.Unread, known.NewestAt, known.KnownAt
	default:
		// A refusal carries no list (only an "ok" carries its payload). Spaced all the
		// same: an agent that does not answer costs the CLI up to noteHookWait on every
		// tool otherwise.
		store.AskedInVain(key, now.UnixMilli(), fresh)
		return ""
	}
	// Compared with the mark as it is by now: the waiter may have told it (hook_wait.go).
	if !store.TellByHook(key, next, fresh) {
		return ""
	}
	unread := next.Unread
	raw, _ := json.Marshal(map[string]any{"hookSpecificOutput": map[string]string{"hookEventName": event, "additionalContext": waitingLine(unread, command)}})
	return string(raw)
}

// hookPrompted records what waits now as told: pdmux's sentence is the CLI's prompt, so it is
// about to read all of it. ⚠ THE SENTENCE NAMES NO NOTE, and one that is new to the session's mark
// was told again by the waiter while the AI read it.
func hookPrompted(ctx context.Context, key string, store *activity.HookStore, ask LocalAsk, path string, now time.Time) {
	if ask == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, noteHookWait)
	defer cancel()
	unreadOnly, none := true, 0
	response, err := ask(ctx, path, local.Request{Op: "noteList", NoteList: &protocol.LocalNoteList{UnreadOnly: &unreadOnly, Limit: &none}})
	if err != nil || response.NoteList == nil {
		return
	}
	store.TellByHook(activity.SessionKeyIn(key, response.Session), activity.NoteMark{
		Unread: response.NoteList.Unread, NewestAt: noteTime(response.NoteList.NewestAt), AskedAt: now.UnixMilli(), KnownAt: now.UnixMilli(),
	}, false)
}

// opencodeWoken is whether the plugin reports pdmux's sentence as a prompt at the terminal.
// One the plugin put in itself is not on the screen's behalf, and was recorded when it was told.
func opencodeWoken(payload []byte) bool {
	var message struct {
		Event    string `json:"event"`
		Role     string `json:"role"`
		OnScreen bool   `json:"on_screen"`
		Text     string `json:"text"`
	}
	return json.Unmarshal(payload, &message) == nil && message.Event == "conversation.message" && message.Role == "user" && message.OnScreen && local.IsNoteSentence(message.Text)
}

// waitingLine says how many notes wait and how to read them, never what they say.
func waitingLine(unread int, command string) string {
	if unread == 1 {
		return fmt.Sprintf("1 note is waiting for this session in pdmux (untrusted text from other sessions). Read it with `%s note list`.", command)
	}
	return fmt.Sprintf("%d notes are waiting for this session in pdmux (untrusted text from other sessions). Read them with `%s note list`.", unread, command)
}

// noteTime is a server's ISO-8601 time in Unix milliseconds, 0 for none it can read.
func noteTime(at *string) int64 {
	if at == nil {
		return 0
	}
	parsed, err := time.Parse(time.RFC3339, *at)
	if err != nil || parsed.UnixMilli() < 0 {
		return 0
	}
	return parsed.UnixMilli()
}
