package activity

import (
	"encoding/json"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// shellTool is the tool whose call is its command line (ToolLine.Command); any
// other tool's call is its input (ToolLine.Input).
const shellTool = "Bash"

// ToolInput is what a tool record keeps of a call's input: the top-level fields
// that are text, a number or true or false, each whole or by name only.
//
// ⚠ A VALUE IS KEPT WHOLE OR NOT AT ALL. A check asks whether a pattern matches
// a value, and half a value answers wrongly in both directions ("$" matches
// where it was cut). A field that is not kept whole is named in Partial, and a
// check reads it as "cannot tell".
//
// ⚠ IT CAN HOLD SECRETS, as a command line can: it lives only in this
// user-only file, never in a log or a frame. What a tool writes into a file is
// never kept (contentField), nor a field named as a secret (secretField).
type ToolInput struct {
	Values map[string]string `json:"v,omitempty"`
	// Partial names the fields whose value is not here: too long, past the
	// call's bounds, a list or an object, a file's content, a secret.
	Partial []string `json:"x,omitempty"`
	// More says the input had fields neither names: the payload was cut, or
	// there were more than the bounds name.
	More bool `json:"more,omitempty"`
}

// FieldState is what a record can say about one field of a call's input.
type FieldState int

const (
	// FieldUnknown: the field may have been there, and its value is not here.
	FieldUnknown FieldState = iota
	// FieldAbsent: the call had no such field.
	FieldAbsent
	// FieldKept: the value is here, whole.
	FieldKept
)

// Field is a field's value as text. A nil input, the line of a hook that kept
// none, can say nothing about any field.
func (in *ToolInput) Field(name string) (string, FieldState) {
	if in == nil {
		return "", FieldUnknown
	}
	if value, ok := in.Values[name]; ok {
		return value, FieldKept
	}
	if in.More || slices.Contains(in.Partial, name) {
		return "", FieldUnknown
	}
	return "", FieldAbsent
}

// Bounds on one call's input, from the contract. The whole of it is bounded as
// a command line is, so a record of either is as large.
const (
	toolInputFields = protocol.SessionCheckLimitsInputFields
	toolInputValue  = protocol.SessionCheckLimitsInputValue
	toolInputTotal  = protocol.SessionCheckLimitsCommand
)

// pathFields are the fields of a change tool (ChangeTools) that name its file.
// They are the only ones of its input that are kept.
var pathFields = map[string]bool{"file_path": true, "notebook_path": true}

// contentNames are the fields that carry what a tool writes into a file, or
// what it replaces there, as tools name them (compared without case, "_" and
// "-"). The change tools are Claude Code's own; an MCP server's write tools
// have other names and the same fields.
var contentNames = map[string]bool{
	"content": true, "contents": true, "filecontent": true, "filecontents": true, "filetext": true,
	"newstring": true, "oldstring": true, "newstr": true, "oldstr": true, "newtext": true, "oldtext": true,
	"inserttext": true, "newsource": true, "oldsource": true, "source": true, "body": true, "code": true,
	"edits": true, "patch": true, "diff": true, "data": true, "blob": true, "base64": true,
}

// secretEnds are how the name of a field that carries a credential ends.
var secretEnds = []string{"password", "passwd", "passphrase", "secret", "token", "apikey", "privatekey", "credential", "credentials", "authorization", "cookie",
	"accesskey", "secretkey", "signingkey", "pwd", "jwt", "otp"}

func contentField(name string) bool { return contentNames[plainName(name)] }

func secretField(name string) bool {
	plain := plainName(name)
	return slices.ContainsFunc(secretEnds, func(end string) bool { return strings.HasSuffix(plain, end) })
}

func plainName(name string) string {
	return strings.NewReplacer("_", "", "-", "").Replace(strings.ToLower(name))
}

// askable is whether a rule can name the field (CHECK_INPUT_FIELD_PATTERN in
// the contract); one it cannot is not worth keeping.
func askable(name string) bool {
	if name == "" || len(name) > 64 {
		return false
	}
	for i, char := range []byte(name) {
		letter := char == '_' || char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z'
		if !letter && (i == 0 || char != '-' && (char < '0' || char > '9')) {
			return false
		}
	}
	return true
}

// inputKeeper collects a call's input field by field, within the bounds.
type inputKeeper struct {
	kept  ToolInput
	total int
	// whole is set once the input was read to its end.
	whole bool
}

// drop forgets a field: a payload that names one twice means the last.
func (k *inputKeeper) drop(name string) {
	if value, ok := k.kept.Values[name]; ok {
		k.total -= utf8.RuneCountInString(value)
		delete(k.kept.Values, name)
	}
	k.kept.Partial = slices.DeleteFunc(k.kept.Partial, func(other string) bool { return other == name })
}

func (k *inputKeeper) partial(name string) {
	if len(k.kept.Partial) >= toolInputFields {
		k.kept.More = true
		return
	}
	k.kept.Partial = append(k.kept.Partial, name)
}

// add records a field whose value is a scalar token, or an object or a list
// (a json.Delim) whose inside is not kept.
func (k *inputKeeper) add(name string, token json.Token) {
	if !askable(name) {
		return
	}
	k.drop(name)
	var text string
	switch value := token.(type) {
	case nil:
		// null is how a tool says the field is not there.
		return
	case string:
		text = value
	case json.Number:
		text = value.String()
	case bool:
		text = "false"
		if value {
			text = "true"
		}
	default:
		k.partial(name)
		return
	}
	length := utf8.RuneCountInString(text)
	if contentField(name) || secretField(name) || length > toolInputValue || k.total+length > toolInputTotal || len(k.kept.Values) >= toolInputFields {
		k.partial(name)
		return
	}
	if k.kept.Values == nil {
		k.kept.Values = map[string]string{}
	}
	k.kept.Values[name] = text
	k.total += length
}

// input is what the record keeps of the call of tool: of a change tool, the
// path of its file and nothing else.
func (k *inputKeeper) input(tool string) *ToolInput {
	if ChangeTools[tool] {
		for _, name := range sortedNames(k.kept.Values) {
			if !pathFields[name] {
				k.drop(name)
				k.partial(name)
			}
		}
	}
	kept := k.kept
	kept.More = kept.More || !k.whole
	return &kept
}

func sortedNames(values map[string]string) []string {
	names := make([]string, 0, len(values))
	for name := range values {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}
