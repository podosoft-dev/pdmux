package activity

import (
	"encoding/json"
	"regexp"
	"strings"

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
	// Prompt says a person submitted a prompt (UserPromptSubmit, less the
	// prompts the CLI submits itself: automaticPrompt).
	Prompt bool
	// PromptTag is the tag a person's prompt begins with (promptTag): a wrapper
	// a newer CLI submits itself shows up by name. Never the prompt's text.
	PromptTag string
	// Transcript and PromptID say where the agent finds the CLI's own row for
	// a person's prompt (transcript.go): the hook runs before it is written.
	Transcript, PromptID string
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
				update.Ended = EndedInterrupt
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
				update.Prompt = !automaticPrompt(adapter, prompt)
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
		if update.Event == "session.deleted" {
			update.End = true
		} else if !hookStates[update.State] {
			return HookUpdate{}, false
		}
	default:
		return HookUpdate{}, false
	}
	update.Event = bounded(update.Event, 64)
	return update, true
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
