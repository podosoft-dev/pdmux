package activity

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
)

// AnsweredAsk is how the last question or plan of a run was answered: ID is its occurrence
// (MuxAsk.ID), Tag its one answer, hashed, since an answer can hold secrets. "" is an answer that
// is no text of its own: an approved plan, a row with a note.
type AnsweredAsk struct {
	ID  string `json:"id"`
	Tag string `json:"tag,omitempty"`
}

// answerTag hashes an answer without its white space, which the CLI draws in other places and
// trims at the end.
func answerTag(answer string) string {
	sum := sha256.Sum256([]byte(strings.Join(strings.Fields(answer), "")))
	return hex.EncodeToString(sum[:16])
}

// answeredBy is the answer in the result of a question's or a plan's own call, ok only for a
// question with one answer and an approved plan.
//
// Claude Code 2.1.353 (recorded 2026-12-20) has the answers under the questions' texts, a text of
// the free-text row as the answer itself and one typed on another row as that row's note. A plan
// that was sent back has no result.
func answeredBy(raw map[string]json.RawMessage) (tag string, ok bool) {
	if stringOf(raw["hook_event_name"]) != "PostToolUse" {
		return "", false
	}
	switch stringOf(raw["tool_name"]) {
	case "ExitPlanMode":
		return "", true
	case "AskUserQuestion":
		var result struct {
			Answers     map[string]string `json:"answers"`
			Annotations map[string]struct {
				Notes string `json:"notes"`
			} `json:"annotations"`
		}
		if json.Unmarshal(raw["tool_response"], &result) != nil || len(result.Answers) != 1 {
			return "", false
		}
		for question, answer := range result.Answers {
			if result.Annotations[question].Notes == "" {
				tag = answerTag(answer)
			}
		}
		return tag, true
	}
	return "", false
}

// AskAnswered says what the CLI's hooks said of how the ask id was answered in the terminal key:
// known only once the result of its own call came, and text whether that answer is exactly text.
func (o *Observer) AskAnswered(key string, pids []int, id, text string) (same, known bool) {
	if o.hooks == nil || key == "" || id == "" {
		return false, false
	}
	record, ok := o.hooks.Read(key)
	if !ok || (len(pids) > 0 && !slices.Contains(pids, record.PID)) || record.Answered == nil || record.Answered.ID != id {
		return false, false
	}
	return record.Answered.Tag == answerTag(text), true
}
