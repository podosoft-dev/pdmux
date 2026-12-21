package activity

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// Several tool calls of one message run at once, and an open question belongs
// to one of them. Measured with Claude Code 2.1.347 on 2026-12-15 (hooks that
// only logged their input; two Bash calls in one message):
//
//   - the first asks, the second runs: PreToolUse 1, PermissionRequest 1,
//     PreToolUse 2, PostToolUse 2, and after the answer PostToolUse 1,
//     PostToolBatch, Stop. The dialog stays open while call 2 starts and ends;
//   - both ask: PreToolUse 1, PermissionRequest 1, PreToolUse 2,
//     PermissionRequest 2, all before any answer. The screen shows the earlier
//     (`1 of 2`); after its answer, PostToolUse 1 and the second dialog
//     (`2 of 2`) with no event of its own;
//   - refused, by Escape or by the No row, while the other call ran: no event
//     at all, then the next prompt's UserPromptSubmit;
//   - a subagent's call carries `agent_id` in both PreToolUse and
//     PermissionRequest (round 5, 2026-12-15).
//
// A PermissionRequest names no call (`tool_use_id`, see askOf). It repeats the
// tool and the input of its PreToolUse: all 34 recorded requests matched one
// by agent, tool and input exactly. So the record keeps the calls that started
// and did not end (Calls), a request takes the calls with its key (AskCalls),
// and only those calls' results end the question.
//
// ⚠ WHERE THE HOOKS CANNOT TELL, THE QUESTION STAYS OPEN AND THE SCREEN
// DECIDES. Two calls running the same command have the same key: when one of
// them ends, which one was answered is not known. The question then stays, as
// a new occurrence, so an answer already on its way is refused (ASK_CHANGED)
// and the step reads the session again; nothing is pressed on a dialog the
// answer was not for. A question the CLI drops without an event (a refusal)
// is ended by the screen (an input box under a waiting record) or by the next
// prompt, as before. An ask whose calls are unknown (an older record, a
// request with no matching PreToolUse) ends with any tool event, as before.

// HookCall is a tool call that started (PreToolUse) and did not end: its
// `tool_use_id` and its key (callKey).
type HookCall struct {
	ID  string `json:"id"`
	Key string `json:"key"`
}

// QueuedAsk is an ask of another call that came while one was open. It
// becomes the record's ask, as a new occurrence, when the one before it ends.
type QueuedAsk struct {
	Ask   protocol.MuxAsk `json:"ask"`
	AskID string          `json:"askId,omitempty"`
	Calls []string        `json:"calls"`
}

const (
	// callsMax bounds the open calls kept: a message runs a handful at once.
	callsMax = 32
	// queuedMax bounds the asks queued behind the open one.
	queuedMax = 8
	callIDMax = 128
)

// callOf reads what a Claude Code event says about tool calls (HookUpdate).
func callOf(event string, raw map[string]json.RawMessage) (tool bool, call, key string, ends bool) {
	id := bounded(stringOf(raw["tool_use_id"]), callIDMax)
	switch event {
	case "PreToolUse":
		return true, id, callKey(raw), false
	case "PostToolUse", "PostToolUseFailure":
		return true, id, "", true
	case "PostToolBatch":
		return true, "", "", false
	case "PermissionRequest":
		return false, "", callKey(raw), false
	}
	return false, "", "", false
}

// callKey is what a call runs: its agent (`agent_id`, none for the main
// conversation), tool and input, hashed. The input is compacted, so a
// difference in white space between two events does not part them.
func callKey(raw map[string]json.RawMessage) string {
	var input bytes.Buffer
	if json.Compact(&input, raw["tool_input"]) != nil {
		input.Reset()
	}
	sum := sha256.New()
	for _, part := range [][]byte{[]byte(stringOf(raw["agent_id"])), []byte(stringOf(raw["tool_name"])), input.Bytes()} {
		sum.Write(part)
		sum.Write([]byte{0})
	}
	return hex.EncodeToString(sum.Sum(nil)[:16])
}

// turnBoundary events start or end a turn: no call of the last one is open
// after them.
var turnBoundary = map[string]bool{"UserPromptSubmit": true, "Stop": true, "StopFailure": true, "Interrupt": true, "SessionStart": true, "SessionEnd": true}

// nextCalls is the open calls after one event.
func nextCalls(calls []HookCall, update HookUpdate) []HookCall {
	if turnBoundary[update.Event] {
		return nil
	}
	if update.Call == "" {
		return calls
	}
	next := slices.DeleteFunc(slices.Clone(calls), func(c HookCall) bool { return c.ID == update.Call })
	if !update.CallEnds && update.Event == "PreToolUse" {
		next = append(next, HookCall{ID: update.Call, Key: update.CallKey})
		if len(next) > callsMax {
			next = next[len(next)-callsMax:]
		}
	}
	if len(next) == 0 {
		return nil
	}
	return next
}

// callsAsked is the calls a new ask belongs to: its own call for a question
// or a plan (PreToolUse), the open calls with its key for a permission.
func callsAsked(calls []HookCall, update HookUpdate) []string {
	if update.Event == "PreToolUse" {
		if update.Call == "" {
			return nil
		}
		return []string{update.Call}
	}
	if update.CallKey == "" {
		return nil
	}
	var ids []string
	for _, c := range calls {
		if c.Key == update.CallKey {
			ids = append(ids, c.ID)
		}
	}
	return ids
}

// askOfCalls decides the record's ask and state from the calls when the
// previous record holds an ask whose calls are known, and says whether it did:
//   - an event of another call, or a PostToolBatch, leaves the ask, its queue
//     and the waiting state as they were (a question of that call queues);
//   - a permission request of other calls queues behind the open ask, which
//     is the one the screen shows;
//   - the result of the ask's own call ends it: the next queued ask is the
//     record's ask then, or none.
func askOfCalls(record *HookRecord, previous HookRecord, update HookUpdate) bool {
	if previous.Ask == nil || len(previous.AskCalls) == 0 {
		return false
	}
	keep := func() {
		record.State = previous.State
		record.Ask, record.AskID = previous.Ask, previous.AskID
		record.AskCalls, record.Queued = previous.AskCalls, previous.Queued
	}
	own := update.Call != "" && slices.Contains(previous.AskCalls, update.Call)
	switch {
	case update.Tool && own && update.CallEnds:
		keep()
		if update.Answer != nil && previous.Ask.ID != nil {
			record.Answered = &AnsweredAsk{ID: *previous.Ask.ID, Tag: *update.Answer}
		}
		record.Queued = dropCall(previous.Queued, update.Call)
		if rest := slices.DeleteFunc(slices.Clone(previous.AskCalls), func(id string) bool { return id == update.Call }); len(rest) > 0 {
			// Another open call runs the same: which one was answered is not
			// known. The ask stays, as a new occurrence (see the top of the file).
			record.Ask, record.AskCalls = withOccurrence(*previous.Ask), rest
			return true
		}
		if len(record.Queued) > 0 {
			next := record.Queued[0]
			record.Ask, record.AskID, record.AskCalls = withOccurrence(next.Ask), next.AskID, next.Calls
			record.Queued = slices.Clone(record.Queued[1:])
			if len(record.Queued) == 0 {
				record.Queued = nil
			}
			return true
		}
		record.State = update.State
		record.Ask, record.AskID, record.AskCalls, record.Queued = nil, "", nil, nil
		return true
	case update.Tool && !own && (update.Call != "" || update.Event == "PostToolBatch"):
		keep()
		if update.CallEnds {
			record.Queued = dropCall(previous.Queued, update.Call)
		}
		if update.Ask != nil {
			record.Queued = queue(record.Queued, *update.Ask, update.AskID, callsAsked(record.Calls, update))
		}
		return true
	case update.Event == "PermissionRequest" && update.Ask != nil:
		asked := callsAsked(record.Calls, update)
		if len(asked) == 0 || slices.ContainsFunc(asked, func(id string) bool { return slices.Contains(previous.AskCalls, id) }) {
			return false
		}
		keep()
		if !queuedFor(previous.Queued, asked) {
			record.Queued = queue(previous.Queued, *update.Ask, update.AskID, asked)
		}
		return true
	}
	return false
}

// withOccurrence is ask as a new occurrence, with an id of its own.
func withOccurrence(ask protocol.MuxAsk) *protocol.MuxAsk {
	occurrence := newAskOccurrence()
	ask.ID = &occurrence
	return &ask
}

// queue adds an ask behind the others, without an id until it is the
// record's ask, and keeps the earliest queuedMax.
func queue(queued []QueuedAsk, ask protocol.MuxAsk, askID string, calls []string) []QueuedAsk {
	if len(calls) == 0 || len(queued) >= queuedMax {
		return queued
	}
	ask.ID = nil
	return append(slices.Clone(queued), QueuedAsk{Ask: ask, AskID: askID, Calls: calls})
}

// queuedFor is whether an ask of these calls is queued already.
func queuedFor(queued []QueuedAsk, calls []string) bool {
	return slices.ContainsFunc(queued, func(q QueuedAsk) bool {
		return slices.ContainsFunc(q.Calls, func(id string) bool { return slices.Contains(calls, id) })
	})
}

// dropCall takes an ended call out of the queued asks, and an ask with no
// call left out of the queue.
func dropCall(queued []QueuedAsk, call string) []QueuedAsk {
	var next []QueuedAsk
	for _, q := range queued {
		q.Calls = slices.DeleteFunc(slices.Clone(q.Calls), func(id string) bool { return id == call })
		if len(q.Calls) > 0 {
			next = append(next, q)
		}
	}
	return next
}
