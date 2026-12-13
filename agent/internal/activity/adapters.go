package activity

import (
	"encoding/json"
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
	// Prompt says a prompt was submitted (UserPromptSubmit).
	Prompt bool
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
			update.Prompt = update.Event == "UserPromptSubmit"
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
