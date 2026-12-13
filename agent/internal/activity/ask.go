package activity

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// Ask kinds, as the contract's `muxAsk.kind` carries them.
const (
	AskQuestion   = "question"
	AskPlan       = "plan"
	AskPermission = "permission"
)

// The contract's bounds on an ask (packages/protocol `muxAskSchema`). zod counts
// a string's length in UTF-16 units, so cut does too: a character outside the
// Basic Multilingual Plane counts twice, and an ask the agent cut is never one
// the server rejects.
const (
	askToolMax        = 64
	askPathMax        = 1024
	askQuestionsMax   = 4
	askHeaderMax      = 128
	askQuestionMax    = 1024
	askOptionsMax     = 8
	askLabelMax       = 256
	askDescriptionMax = 512
)

// askOf reads what a Claude Code or Codex hook payload says the CLI is asking.
// The second result is the tool call it belongs to (`tool_use_id`), "" when the
// payload has none.
//
// The shapes are the hook payloads as documented (code.claude.com/docs/en/hooks,
// read 2026-12-13): `PreToolUse` carries `tool_name` and `tool_input`; the
// AskUserQuestion tool's input is `questions[]` of `question`, `header`,
// `options[]` (`label`, `description`) and `multiSelect`; ExitPlanMode's is
// `plan` and `planFilePath`. `PermissionRequest` carries `tool_name` and
// `tool_input` for Claude Code and Codex alike.
//
// ⚠ THE TEXT CAN HOLD SECRETS (a command line, a plan quoting a file). It goes
// into the record file, which only this user can read, and never into a log.
func askOf(event string, raw map[string]json.RawMessage) (*protocol.MuxAsk, string) {
	tool := stringOf(raw["tool_name"])
	id := stringOf(raw["tool_use_id"])
	var input map[string]json.RawMessage
	_ = json.Unmarshal(raw["tool_input"], &input)
	switch {
	case event == "PreToolUse" && tool == "AskUserQuestion":
		return questionAsk(input), id
	case event == "PreToolUse" && tool == "ExitPlanMode":
		ask := newAsk(AskPlan)
		ask.Text, ask.Truncated = cutText(stringOf(input["plan"]), protocol.AskTextMax, ask.Truncated)
		if path, cut := cut(stringOf(input["planFilePath"]), askPathMax); path != "" {
			ask.Path = &path
			ask.Truncated = orTrue(ask.Truncated, cut)
		}
		return finish(ask), id
	case event == "PermissionRequest":
		ask := newAsk(AskPermission)
		if name, cut := cut(bounded(tool, askToolMax), askToolMax); name != "" {
			ask.Tool = &name
			ask.Truncated = orTrue(ask.Truncated, cut)
		}
		ask.Text, ask.Truncated = cutText(permissionSubject(raw["tool_input"], input), protocol.AskTextMax, ask.Truncated)
		return finish(ask), id
	}
	return nil, ""
}

func newAsk(kind string) *protocol.MuxAsk {
	ask := protocol.NewMuxAsk()
	ask.Kind = kind
	return &ask
}

func questionAsk(input map[string]json.RawMessage) *protocol.MuxAsk {
	ask := newAsk(AskQuestion)
	var questions []struct {
		Question string `json:"question"`
		Header   string `json:"header"`
		Options  []struct {
			Label       string `json:"label"`
			Description string `json:"description"`
		} `json:"options"`
		MultiSelect *bool `json:"multiSelect"`
	}
	_ = json.Unmarshal(input["questions"], &questions)
	if len(questions) > askQuestionsMax {
		questions = questions[:askQuestionsMax]
		ask.Truncated = orTrue(ask.Truncated, true)
	}
	var wasCut bool
	for _, q := range questions {
		question := protocol.MuxAskQuestion{Options: []protocol.MuxAskOption{}, Multi: q.MultiSelect}
		question.Text, wasCut = cut(q.Question, askQuestionMax)
		ask.Truncated = orTrue(ask.Truncated, wasCut)
		if header, wasCut := cut(q.Header, askHeaderMax); header != "" {
			question.Header = &header
			ask.Truncated = orTrue(ask.Truncated, wasCut)
		}
		options := q.Options
		if len(options) > askOptionsMax {
			options = options[:askOptionsMax]
			ask.Truncated = orTrue(ask.Truncated, true)
		}
		for _, o := range options {
			option := protocol.MuxAskOption{}
			option.Label, wasCut = cut(o.Label, askLabelMax)
			ask.Truncated = orTrue(ask.Truncated, wasCut)
			if description, wasCut := cut(o.Description, askDescriptionMax); description != "" {
				option.Description = &description
				ask.Truncated = orTrue(ask.Truncated, wasCut)
			}
			question.Options = append(question.Options, option)
		}
		ask.Questions = append(ask.Questions, question)
	}
	if len(questions) > 0 {
		ask.Text, ask.Truncated = cutText(questions[0].Question, protocol.AskTextMax, ask.Truncated)
	}
	return finish(ask)
}

// permissionSubject is what a permission is for: the command of a shell tool,
// the file of a file tool, else the tool's whole input as compact JSON. It reads
// the input's fields rather than the tool's name, because the two CLIs name
// their tools differently (Bash, shell, exec_command) and both say `command`.
func permissionSubject(rawInput json.RawMessage, input map[string]json.RawMessage) string {
	if command := input["command"]; command != nil {
		if text := stringOf(command); text != "" {
			return text
		}
		var words []string
		if json.Unmarshal(command, &words) == nil && len(words) > 0 {
			return strings.Join(words, " ")
		}
	}
	for _, key := range []string{"file_path", "notebook_path", "path"} {
		if path := stringOf(input[key]); path != "" {
			return path
		}
	}
	if len(rawInput) == 0 || string(rawInput) == "null" {
		return ""
	}
	var compact bytes.Buffer
	if json.Compact(&compact, rawInput) != nil {
		return ""
	}
	return compact.String()
}

// finish leaves Truncated absent rather than false, as the contract's optional key.
func finish(ask *protocol.MuxAsk) *protocol.MuxAsk {
	if ask.Truncated != nil && !*ask.Truncated {
		ask.Truncated = nil
	}
	return ask
}

func cutText(text string, limit int, truncated *bool) (string, *bool) {
	value, wasCut := cut(text, limit)
	return value, orTrue(truncated, wasCut)
}

func orTrue(flag *bool, cut bool) *bool {
	if !cut {
		return flag
	}
	yes := true
	return &yes
}

// cut keeps the longest prefix of value within limit UTF-16 units, on a
// character boundary, and says whether anything was dropped.
func cut(value string, limit int) (string, bool) {
	units := 0
	for i, r := range value {
		width := 1
		if r > 0xFFFF {
			width = 2
		}
		if units+width > limit {
			return value[:i], true
		}
		units += width
	}
	return value, false
}
