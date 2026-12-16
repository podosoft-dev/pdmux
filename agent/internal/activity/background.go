package activity

import (
	"encoding/json"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// backgroundMax is the largest count the contract takes (muxBackgroundSchema).
// A larger one would take the whole heartbeat with it.
const backgroundMax = 999

// backgroundOf counts what Claude Code's Stop hook lists in `background_tasks`:
// "each entry describes one in-flight task" (code.claude.com/docs/en/hooks,
// read 2026-12-16; sent since 2.1.145). nil means unknown: the list is absent,
// as from an older CLI and from Codex, or is not the list it is documented as.
//
// A `subagent` and the CLI's own `workflow` end by themselves and wake the CLI
// with their result. Every other kind (`shell`, `monitor`, `MCP task`,
// `teammate`, `cloud session`, one a newer CLI adds) may never end.
//
// ⚠ ONLY THE KIND IS READ. `description` and `command` are a person's and the
// model's words and can hold a secret: they reach no file and no heartbeat.
func backgroundOf(raw json.RawMessage) *protocol.MuxBackground {
	var tasks []struct {
		Type string `json:"type"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &tasks) != nil || tasks == nil {
		return nil
	}
	left := &protocol.MuxBackground{}
	for _, task := range tasks {
		switch task.Type {
		case "subagent", "workflow":
			left.Agents++
		default:
			left.Others++
		}
	}
	left.Agents, left.Others = min(left.Agents, backgroundMax), min(left.Others, backgroundMax)
	return left
}

// TurnRest is what the CLI's main conversation last said of its own turn.
//
// ⚠ A SUBAGENT WORKS ON AFTER THE TURN THAT STARTED IT HAS ENDED, and its tool
// calls reach the same record. They make the record busy; they do not make the
// ended turn run again, and nothing it left running has ended by them.
type TurnRest struct {
	// Ended is how the turn ended (EndedStop, EndedInterrupt, EndedFailure), ""
	// while one runs and when the CLI did not say.
	Ended string `json:"ended,omitempty"`
	// Background is what it left running, nil when the CLI did not say.
	Background *protocol.MuxBackground `json:"background,omitempty"`
	// Seq is when the event that said so reached its hook (HookRecord.Seq).
	Seq int64 `json:"seq,omitempty"`
}

// after is the rest once update, which reached its hook at stamp, has spoken.
//
//   - A subagent's event (`agent_id`) and a notification leave it: neither is a
//     turn of the main conversation. `idle_prompt` is the one that counts: it
//     comes only when no background agent runs, so it corrects a count left
//     from a task somebody stopped. It says nothing of commands.
//   - The end of a turn sets it, and every other event of the main conversation
//     (a prompt, a tool call, a session that starts or is cleared) empties it.
//   - An event that reached its hook earlier than the one that spoke last says
//     nothing. The hooks of a turn's end and of a subagent's call run at once,
//     so either can write first.
func (r TurnRest) after(update HookUpdate, stamp int64) TurnRest {
	switch {
	case stamp < r.Seq || update.Sub:
		return r
	case update.Event == "Notification":
		if update.State == StateIdle && r.Background != nil {
			r.Background = &protocol.MuxBackground{Others: r.Background.Others}
		}
		return r
	}
	return TurnRest{Ended: update.Ended, Background: update.Background, Seq: stamp}
}

// latestRest is what the main conversation said last, among the records of one
// run, earliest first.
func latestRest(records []HookRecord) TurnRest {
	var rest TurnRest
	for _, record := range records {
		if record.Rest.Seq >= rest.Seq {
			rest = record.Rest
		}
	}
	return rest
}
