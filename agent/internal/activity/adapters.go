package activity

import (
	"encoding/json"
	pathpkg "path"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// HookUpdate is what one hook invocation means for a terminal's record.
type HookUpdate struct {
	State  string
	Event  string
	Model  string
	Effort string
	// End means the CLI's session ended: the record is removed.
	End bool
	// Ask is what the CLI asks with this event, and AskID the tool call it
	// belongs to; nil when the event asks nothing.
	Ask   *protocol.MuxAsk
	AskID string
	// KeepAsk says the event does not end a question already held: a permission
	// dialog, an elicitation or a notification about the same wait.
	KeepAsk bool
	// Ended is how a turn ended (EndedStop, EndedInterrupt, EndedFailure), ""
	// when this event says nothing about it.
	Ended string
	// Refused says the event closed the question held without an answer: Claude
	// Code's Interrupt with `reason: permission_denied`, which is all it sends
	// when the stop key closes a permission dialog (HookRecord.Refused).
	Refused bool
	// Prompt says a person submitted a prompt (UserPromptSubmit, less the
	// prompts the CLI submits itself: automaticPrompt).
	Prompt bool
	// Woken says the prompt is pdmux's own sentence about waiting notes, typed or put in
	// the CLI's queue: not a person's either.
	Woken bool
	// PromptTag is the tag a person's prompt begins with (promptTag): a wrapper
	// a newer CLI submits itself shows up by name. Never the prompt's text.
	PromptTag string
	// Transcript and PromptID say where the agent finds the CLI's own row for
	// a person's prompt (transcript.go): the hook runs before it is written.
	Transcript, PromptID string
	// Conversation is the CLI's conversation this event belongs to, and
	// ConversationTranscript the path of its transcript, both "" when the
	// payload does not name a usable one (conversationOf).
	Conversation, ConversationTranscript string
	// Said is the conversation an opencode message belongs to, for the record of its text,
	// whether or not the terminal shows it. It never moves the terminal's record.
	Said string
	// OnScreen is that the terminal shows that conversation now, as far as this CLI can say.
	OnScreen bool
	// Tool says the event is about the CLI's tool calls (PreToolUse,
	// PostToolUse, PostToolUseFailure, PostToolBatch); Call is the call it
	// names (`tool_use_id`), CallEnds that it is that call's result, and
	// CallKey what the call runs, so a PermissionRequest, which names no call,
	// finds the call it asks for (hook_calls.go). Read for Claude Code only.
	Tool, CallEnds bool
	Call, CallKey  string
	// Answer is what the result of a question or a plan says of its answer (answeredBy), nil for
	// any other event. Read for Claude Code only.
	Answer *string
	// Sub says the event happened inside a subagent, not in the main
	// conversation, and Background is what the main conversation's turn left
	// running when it ended, nil when the event does not say (background.go).
	// Read for Claude Code only.
	Sub        bool
	Background *protocol.MuxBackground
}

// How a turn ended, as `muxActivity.ended` carries it.
const (
	EndedStop      = "stop"
	EndedInterrupt = "interrupt"
	EndedFailure   = "failure"
)

// Adapters are the hook formats `pdmux-agent hook <adapter>` reads.
var Adapters = []string{"claude", "codex", "opencode"}

// ParseHook reads one hook payload. ok is false for an event that says
// nothing about the state (a subagent finishing, a configuration change): the
// record stays as it was.
//
// Claude Code and Codex share a shape — `hook_event_name` and the event's own
// fields (code.claude.com/docs/en/hooks; learn.chatgpt.com/docs/hooks, both
// read 2026-12-09). The opencode plugin pdmux installs sends `event` with the
// state already decided, since an opencode plugin sees typed events, not a
// payload to interpret.
func ParseHook(adapter string, payload []byte) (HookUpdate, bool) {
	var raw map[string]json.RawMessage
	if json.Unmarshal(payload, &raw) != nil {
		return HookUpdate{}, false
	}
	update := HookUpdate{Model: modelOf(raw["model"]), Effort: effortOf(raw["effort"])}
	switch adapter {
	case "claude", "codex":
		update.Event = stringOf(raw["hook_event_name"])
		if adapter == "codex" && update.Event == "" && stringOf(raw["type"]) == "agent-turn-complete" {
			// Codex's `notify` program: a JSON argument, sent when a turn ends.
			update.Event, update.State, update.Ended = "agent-turn-complete", StateIdle, EndedStop
			break
		}
		switch update.Event {
		case "SessionStart", "Stop", "StopFailure", "Interrupt":
			update.State = StateIdle
			switch update.Event {
			case "Stop":
				update.Ended = EndedStop
			case "StopFailure":
				update.Ended = EndedFailure
			case "Interrupt":
				// `{"hook_event_name":"Interrupt","source":"user","reason":…,"via":"terminal"}`:
				// `stop` for Escape on a turn, `permission_denied` for Escape on a
				// permission dialog, and no Stop after either (Claude Code 2.1.345
				// and 2.1.346, 2026-12-13).
				update.Ended = EndedInterrupt
				update.Refused = stringOf(raw["reason"]) == "permission_denied"
			}
		case "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "PreCompact", "PostCompact":
			update.State = StateBusy
			if update.Event == "PostCompact" && stringOf(raw["trigger"]) == "manual" {
				// `/compact` typed at the prompt sends PreCompact, SessionStart and
				// PostCompact (`trigger: manual`), and no Stop: the CLI is back at
				// its prompt (Claude Code 2.1.346, 2026-12-13). A compaction inside
				// a turn (`trigger: auto`) is followed by the rest of the turn.
				update.State = StateIdle
			}
			if update.Event == "UserPromptSubmit" {
				prompt := stringOf(raw["prompt"])
				// ⚠ BY ITS WORDS, NOT BY WHEN IT CAME (Observer.OwnPrompt): Codex 0.180.0 looks at
				// its queue every 10 seconds, and only after its turn when it is at work.
				update.Woken = local.IsNoteSentence(prompt)
				update.Prompt = !update.Woken && !automaticPrompt(adapter, prompt)
				if update.Prompt {
					update.PromptTag = promptTag(prompt)
				}
				if update.Prompt && adapter == "claude" {
					update.Transcript, update.PromptID = transcriptOf(raw)
				}
			}
			if ask, id := askOf(update.Event, raw); ask != nil {
				// The CLI is about to ask the person and wait for the answer.
				update.State, update.Ask, update.AskID = StateWaiting, ask, id
			}
		case "PermissionRequest", "Elicitation":
			update.State, update.KeepAsk = StateWaiting, true
			if update.Event == "PermissionRequest" {
				update.Ask, update.AskID = askOf(update.Event, raw)
			}
		case "Notification":
			update.KeepAsk = true
			switch stringOf(raw["notification_type"]) {
			case "permission_prompt", "elicitation_dialog", "agent_needs_input":
				update.State = StateWaiting
			case "idle_prompt":
				update.State, update.Ended = StateIdle, EndedStop
			default:
				return HookUpdate{}, false
			}
		case "SessionEnd":
			update.End = true
		default:
			return HookUpdate{}, false
		}
	case "opencode":
		update.Event = stringOf(raw["event"])
		update.State = stringOf(raw["state"])
		// ⚠ AN ANSWER THAT ENDS AFTER `/new`, AND A TEXT PDMUX PUT IN, NAME THE CONVERSATION THE
		// TERMINAL LEFT (measured with 1.19.6). The plugin says which is on the screen; one from
		// before that says nothing, and proves nothing.
		if update.Event == "conversation.message" && string(raw["primary"]) == "true" {
			update.Said, _ = conversationOf(raw)
			if screen := string(raw["on_screen"]); screen != "false" {
				update.Conversation, update.OnScreen = update.Said, screen == "true"
			}
		}
		if update.State == StateWaiting {
			if update.Event == "question.asked" {
				update.Ask, update.AskID = questionAsk(raw), bounded(stringOf(raw["id"]), 128)
			}
			// A message of the conversation says nothing of the question on the screen.
			update.KeepAsk = update.Event == "conversation.message"
		}
		if update.Event == "session.deleted" {
			update.End = true
		} else if !hookStates[update.State] {
			return HookUpdate{}, false
		}
	default:
		return HookUpdate{}, false
	}
	if adapter == "claude" || adapter == "codex" {
		update.Conversation, update.ConversationTranscript = conversationOf(raw)
		update.OnScreen = true
	}
	if adapter == "claude" {
		update.Tool, update.Call, update.CallKey, update.CallEnds = callOf(update.Event, raw)
		if tag, ok := answeredBy(raw); ok {
			update.Answer = &tag
		}
		update.Sub = stringOf(raw["agent_id"]) != ""
		if update.Event == "Stop" {
			update.Background = backgroundOf(raw["background_tasks"])
		}
	}
	update.Event = bounded(update.Event, 64)
	return update, true
}

// conversationPattern is what a conversation id may be, as the contract takes
// it (muxConversationSchema): a letter or a digit first, so the id never reads
// as an option of the command a workflow hands it to.
var conversationPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// conversationOf is the conversation a Claude Code or Codex hook names, and the
// path of its transcript. Every Claude Code hook payload carries both
// (`session_id`, `transcript_path`; 2.1.346, 2026-12-14), and a new
// conversation (`/clear`, a resume) starts with a SessionStart that names the
// new one. Codex's hooks use the same keys and its notify program says
// `thread-id` (read from Codex's documentation, not measured).
//
// The id is "" unless the contract takes it, and the path "" unless it has the
// shape conversationTranscriptOf asks for. Where the path points is checked
// again by the agent before it is reported (reportableTranscript).
func conversationOf(raw map[string]json.RawMessage) (id, transcript string) {
	id = stringOf(raw["session_id"])
	if id == "" {
		id = stringOf(raw["thread-id"])
	}
	if !conversationPattern.MatchString(id) {
		return "", ""
	}
	return id, conversationTranscriptOf(stringOf(raw["transcript_path"]))
}

// conversationTranscriptMax bounds a transcript path as it is sent: its JSON
// encoding, in bytes, so a path of quotes or `<` (six bytes each, escaped)
// stays inside it too. The contract counts the same bytes as JSON writes them
// (JavaScript's JSON escapes less than Go's, so every path sent fits there).
const conversationTranscriptMax = 1024

// conversationTranscriptOf is p when it has the shape of a transcript path the
// agent may report, and "" otherwise: absolute, clean (no `.` or `..` part and
// no doubled or trailing slash, so it names one file as written), at most
// conversationTranscriptMax bytes as sent, and every character a graphic one
// by Go's tables (unicode.IsGraphic).
//
// ⚠ GRAPHIC, NOT "NOT A CONTROL CHARACTER". It refuses control and format
// characters (the C0 and C1 controls; U+202E and U+2066 to U+2069, which turn
// the text around the path; zero-width ones, which hide a part), the line and
// paragraph separators, and every character Go's tables do not know. The
// server refuses control and format characters by its own Unicode tables,
// which may be newer; a format character added since is unknown here, so it is
// refused here too, and a path the server refuses never takes a heartbeat with it.
func conversationTranscriptOf(p string) string {
	if p == "" || !utf8.ValidString(p) || !strings.HasPrefix(p, "/") || pathpkg.Clean(p) != p {
		return ""
	}
	for _, r := range p {
		if !unicode.IsGraphic(r) {
			return ""
		}
	}
	if encoded, err := json.Marshal(p); err != nil || len(encoded)-2 > conversationTranscriptMax {
		return ""
	}
	return p
}

// claudeAutomaticPrompt is the start of a prompt Claude Code submits itself.
// It raises UserPromptSubmit exactly as a typed prompt does, with the same
// keys (session_id, transcript_path, cwd, scratchpad_dir, prompt_id,
// permission_mode, hook_event_name, prompt): only the text tells them apart.
//
// Measured with Claude Code 2.1.346 (2026-12-14): a background command or a
// background subagent that finishes delivers `<task-notification>` and a
// newline, after its turn or between two tool calls of one. The other names
// are read from the 2.1.346 binary, not measured: the CLI's own pattern for
// the messages it delivers itself (`wake`, `relay`, `system-reminder`,
// `system-note`, `task-notification`, `cross-session-message` from another
// session, `agent-message`, after an optional `[…]` lead), and two wrappers
// it writes, `teammate-message teammate_id="…"` and `channel source="…"` (a
// channel plugin's message).
//
// Only the start counts: a person's prompt that quotes a tag further on is
// still theirs.
var claudeAutomaticPrompt = regexp.MustCompile(`^(?:\[[^\]]{1,80}\][ \t]*)?<(?:task-notification|cross-session-message|teammate-message|agent-message|channel|wake|relay|system-reminder|system-note)(?:[\s>]|$)`)

// promptIDPattern is what a prompt id the agent looks for may be.
var promptIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// transcriptOf is the transcript path and prompt id of a UserPromptSubmit
// payload, both empty unless both are usable.
func transcriptOf(raw map[string]json.RawMessage) (path, id string) {
	path, id = stringOf(raw["transcript_path"]), stringOf(raw["prompt_id"])
	if path == "" || len(path) > 4096 || !promptIDPattern.MatchString(id) {
		return "", ""
	}
	return path, id
}

// leadingTag is a tag at the very start of a prompt: lowercase letters and
// hyphens, at most 40, as the CLI's own wrappers are written.
var leadingTag = regexp.MustCompile(`^<([a-z][a-z-]{0,39})(?:[\s>/]|$)`)

// promptTag is the tag a person's prompt begins with, "" when it begins with
// anything else. Only the name leaves the host: a prompt that is a wrapper a
// newer CLI submits itself, and that automaticPrompt does not know yet, is then
// seen by name where it stopped a run.
func promptTag(prompt string) string {
	if match := leadingTag.FindStringSubmatch(prompt); match != nil {
		return match[1]
	}
	return ""
}

// automaticPrompt is whether a submitted prompt came from the CLI rather than
// a person. It still starts or continues a turn; it is not human input.
func automaticPrompt(adapter, prompt string) bool {
	return adapter == "claude" && claudeAutomaticPrompt.MatchString(prompt)
}

func stringOf(raw json.RawMessage) string {
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return ""
	}
	return value
}

// modelOf reads a model given as a string or as an object with an id or a
// display name.
func modelOf(raw json.RawMessage) string {
	if value := stringOf(raw); value != "" {
		return bounded(value, 128)
	}
	var object struct {
		ID          string `json:"id"`
		DisplayName string `json:"display_name"`
	}
	if json.Unmarshal(raw, &object) == nil {
		if object.DisplayName != "" {
			return bounded(object.DisplayName, 128)
		}
		return bounded(object.ID, 128)
	}
	return ""
}

// effortOf reads an effort given as a string or as an object with a level.
func effortOf(raw json.RawMessage) string {
	if value := stringOf(raw); value != "" {
		return bounded(value, 32)
	}
	var object struct {
		Level string `json:"level"`
	}
	if json.Unmarshal(raw, &object) == nil {
		return bounded(object.Level, 32)
	}
	return ""
}

// bounded keeps a value the contract accepts: printable, and no longer than max.
func bounded(value string, max int) string {
	value = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, strings.TrimSpace(value))
	runes := []rune(value)
	if len(runes) > max {
		runes = runes[:max]
	}
	return string(runes)
}
