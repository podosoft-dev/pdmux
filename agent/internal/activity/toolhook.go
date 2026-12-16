package activity

import (
	"bytes"
	"encoding/json"
	"time"
)

// ParseToolHook reads the line a hook payload adds to its terminal's tool
// record. Only Claude Code's hooks are read; ok is false for every other CLI
// and every other event.
//
// Measured with Claude Code 2.1.346 (2026-12-14): PreToolUse comes before a
// call; PostToolUse after one that succeeded; PostToolUseFailure, and no
// PostToolUse, after one that failed (a shell command that exits non-zero
// among them). A call that is interrupted sends neither: its start stays
// alone, and a check reads it as a call whose outcome is unknown.
//
// ⚠ THE PAYLOAD MAY BE CUT. A hook reads at most 1 MiB, and a Write of a large
// file sends its whole content. The fields are read one by one as they come,
// and what came before the cut still counts: the event, the tool and the path
// or command come first, the call's id after the tool's response. An input that
// was cut says so (ToolInput.More), so nobody reads a field that did not arrive
// as one the call did not have.
func ParseToolHook(adapter string, payload []byte, at time.Time) (ToolLine, bool) {
	if adapter != "claude" {
		return ToolLine{}, false
	}
	fields := scanHook(payload)
	line := ToolLine{At: at.UnixMilli()}
	switch fields.event {
	case "UserPromptSubmit", "SessionStart":
		line.Kind = LineHook
		return line, true
	case "PreToolUse":
		line.Kind = LineStart
	case "PostToolUse":
		line.Kind = LineEnd
	case "PostToolUseFailure":
		line.Kind, line.Failed = LineEnd, true
	default:
		return ToolLine{}, false
	}
	if fields.tool == "" {
		return ToolLine{}, false
	}
	line.ID, line.Tool = keepRunes(fields.id, toolIDMax), keepRunes(fields.tool, toolNameMax)
	// An end names its call by id; one whose id was cut off says what it was.
	if line.Kind == LineStart || line.ID == "" {
		if fields.tool == shellTool {
			line.Command = keepRunes(fields.command, ToolCommandMax)
		} else {
			line.Input = fields.input.input(fields.tool)
		}
		if ChangeTools[fields.tool] {
			line.Path = keepRunes(fields.path, toolPathMax)
		}
	}
	return line, true
}

type hookFields struct {
	event, tool, id, command, path string
	input                          inputKeeper
}

// scanHook reads the fields a tool record needs from a payload, as far as the
// payload goes.
func scanHook(payload []byte) hookFields {
	var fields hookFields
	decoder := json.NewDecoder(bytes.NewReader(payload))
	// A number is compared as it was written.
	decoder.UseNumber()
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return fields
	}
	for decoder.More() {
		key, ok := nextKey(decoder)
		if !ok {
			return fields
		}
		switch key {
		case "hook_event_name":
			fields.event, ok = nextString(decoder)
		case "tool_name":
			fields.tool, ok = nextString(decoder)
		case "tool_use_id":
			fields.id, ok = nextString(decoder)
		case "tool_input":
			ok = scanInput(decoder, &fields)
		default:
			ok = skip(decoder)
		}
		if !ok {
			return fields
		}
	}
	return fields
}

// scanInput reads a tool's input: the command of a shell call, the path of a
// file tool, and what a record keeps of any other tool's (inputKeeper).
func scanInput(decoder *json.Decoder, fields *hookFields) bool {
	token, err := decoder.Token()
	if err != nil {
		return false
	}
	if token != json.Delim('{') {
		// Not an object: a scalar is already read, an array is skipped.
		if token == json.Delim('[') {
			return skipRest(decoder, 1)
		}
		return true
	}
	for decoder.More() {
		key, ok := nextKey(decoder)
		if !ok {
			return false
		}
		value, err := decoder.Token()
		if err != nil {
			return false
		}
		if text, isText := value.(string); isText {
			switch key {
			case "command":
				fields.command = text
			case "file_path", "notebook_path":
				fields.path = text
			}
		}
		fields.input.add(key, value)
		if _, nested := value.(json.Delim); nested && !skipRest(decoder, 1) {
			return false
		}
	}
	if _, err = decoder.Token(); err != nil {
		return false
	}
	fields.input.whole = true
	return true
}

func nextKey(decoder *json.Decoder) (string, bool) {
	token, err := decoder.Token()
	if err != nil {
		return "", false
	}
	key, ok := token.(string)
	return key, ok
}

// nextString reads a value, keeping it when it is a string.
func nextString(decoder *json.Decoder) (string, bool) {
	token, err := decoder.Token()
	if err != nil {
		return "", false
	}
	switch value := token.(type) {
	case string:
		return value, true
	case json.Delim:
		return "", skipRest(decoder, 1)
	}
	return "", true
}

// skip reads past one value without keeping it.
func skip(decoder *json.Decoder) bool {
	token, err := decoder.Token()
	if err != nil {
		return false
	}
	if delim, ok := token.(json.Delim); ok && (delim == '{' || delim == '[') {
		return skipRest(decoder, 1)
	}
	return true
}

// skipRest reads to the end of the depth open containers.
func skipRest(decoder *json.Decoder, depth int) bool {
	for depth > 0 {
		token, err := decoder.Token()
		if err != nil {
			return false
		}
		if delim, ok := token.(json.Delim); ok {
			switch delim {
			case '{', '[':
				depth++
			case '}', ']':
				depth--
			}
		}
	}
	return true
}
