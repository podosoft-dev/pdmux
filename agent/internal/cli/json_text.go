package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// jsonText is a person's JSON settings file, changed as text.
//
// ⚠ NOTHING OUTSIDE THE CHANGE MOVES. Parsing a file and writing it again keeps its
// meaning and still rewrites it: the indentation becomes ours, an inline list is spread
// over lines, and `&&` in a command turns into `\u0026\u0026`. So one value at a time is cut
// out of or put into the bytes the person has, in the style of what is next to it, and an
// addition taken out again leaves the file byte for byte as it was.
type jsonText struct{ data []byte }

// jsonNode is one value and where it is in the text: data[start:end].
type jsonNode struct {
	start, end int
	// kind is '{', '[' or 0 for anything else.
	kind byte
	// members are an object's members or a list's items, in order.
	members []jsonMember
}

// jsonMember is one member of an object, or one item of a list (no key, and start is
// the value's own).
type jsonMember struct {
	key   string
	start int
	value jsonNode
}

// newJSONText accepts a file holding one JSON object; an empty one is `{}`.
func newJSONText(data []byte) (*jsonText, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return &jsonText{data: []byte("{}\n")}, nil
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(data, &object); err != nil {
		return nil, fmt.Errorf("not a JSON object, so not editing it: %w", err)
	}
	if object == nil {
		return nil, errors.New("not a JSON object, so not editing it: null")
	}
	return &jsonText{data: append([]byte(nil), data...)}, nil
}

func (t *jsonText) root() jsonNode {
	node, _ := parseNode(t.data, skipSpace(t.data, 0))
	return node
}

// find is the value at path: object keys and list indexes. ok is false when there is
// none. A key that is there twice is an error: which one its reader takes is not ours
// to guess.
func (t *jsonText) find(path ...any) (node jsonNode, ok bool, err error) {
	node = t.root()
	for _, step := range path {
		switch step := step.(type) {
		case string:
			if node.kind != '{' {
				return jsonNode{}, false, nil
			}
			at := -1
			for i, member := range node.members {
				if member.key != step {
					continue
				}
				if at >= 0 {
					return jsonNode{}, false, fmt.Errorf("`%s` is there twice, so not editing it", step)
				}
				at = i
			}
			if at < 0 {
				return jsonNode{}, false, nil
			}
			node = node.members[at].value
		case int:
			if node.kind != '[' || step < 0 || step >= len(node.members) {
				return jsonNode{}, false, nil
			}
			node = node.members[step].value
		}
	}
	return node, true, nil
}

func (t *jsonText) raw(node jsonNode) []byte {
	return append([]byte(nil), t.data[node.start:node.end]...)
}

func (t *jsonText) splice(start, end int, with []byte) {
	out := make([]byte, 0, len(t.data)-(end-start)+len(with))
	out = append(out, t.data[:start]...)
	out = append(out, with...)
	t.data = append(out, t.data[end:]...)
}

// replace puts value (its own text, kept as it is) where node is.
func (t *jsonText) replace(node jsonNode, value []byte) { t.splice(node.start, node.end, value) }

// set gives the object's member key a value (compact JSON), adding it when there is none.
func (t *jsonText) set(key string, value []byte) error {
	node, ok, err := t.find(key)
	if err != nil {
		return err
	}
	if !ok {
		return t.add(value, key)
	}
	t.replace(node, value)
	return nil
}

// add appends value (compact JSON) to the object or list at path; key is "" for a list.
func (t *jsonText) add(value []byte, key string, path ...any) error {
	into, ok, err := t.find(path...)
	if err != nil {
		return err
	}
	if !ok || into.kind == 0 {
		return errors.New("not an object or a list")
	}
	newline, unit := t.style()
	if len(into.members) == 0 {
		open, closing := string(t.data[into.start]), string(t.data[into.end-1])
		indent := t.lineIndent(into.start)
		inline := into.start != t.root().start && !bytes.Contains(t.data[:into.start], []byte("\n"))
		if inline {
			t.splice(into.start, into.end, []byte(open+t.member(key, value, true, "", "", "")+closing))
			return nil
		}
		t.splice(into.start, into.end, []byte(open+newline+indent+unit+t.member(key, value, false, indent+unit, unit, newline)+newline+indent+closing))
		return nil
	}
	last := into.members[len(into.members)-1]
	before := into.start + 1
	if n := len(into.members); n > 1 {
		before = into.members[n-2].value.end
	}
	space := string(t.data[before:last.start])
	if cut := strings.IndexByte(space, ','); cut >= 0 {
		space = space[cut+1:]
	}
	if at := strings.LastIndexByte(space, '\n'); at >= 0 {
		t.splice(last.value.end, last.value.end, []byte(","+newline+space[at+1:]+t.member(key, value, false, space[at+1:], unit, newline)))
		return nil
	}
	separator := ","
	if t.spaced() {
		separator = ", "
	}
	t.splice(last.value.end, last.value.end, []byte(separator+t.member(key, value, true, "", "", "")))
	return nil
}

// member is one member (or, with no key, one item) as text.
func (t *jsonText) member(key string, value []byte, inline bool, indent, unit, newline string) string {
	var out bytes.Buffer
	if key != "" {
		out.WriteString(jsString(key) + ":")
		if !inline || t.spaced() {
			out.WriteByte(' ')
		}
	}
	if inline {
		_ = json.Compact(&out, value)
		return out.String()
	}
	var pretty bytes.Buffer
	_ = json.Indent(&pretty, value, indent, unit)
	out.WriteString(strings.ReplaceAll(pretty.String(), "\n", newline))
	return out.String()
}

// cut takes the index-th member or item out of the object or list at path, with the one
// comma that belonged to it.
func (t *jsonText) cut(index int, path ...any) error {
	from, ok, err := t.find(path...)
	if err != nil {
		return err
	}
	if !ok || index < 0 || index >= len(from.members) {
		return errors.New("no such member")
	}
	member := from.members[index]
	switch {
	case len(from.members) == 1:
		t.splice(from.start+1, from.end-1, nil)
	case index > 0:
		t.splice(from.members[index-1].value.end, member.value.end, nil)
	default:
		t.splice(member.start, from.members[1].start, nil)
	}
	return nil
}

// cutKey is cut by name; a key that is not there is nothing to do.
func (t *jsonText) cutKey(key string, path ...any) error {
	from, ok, err := t.find(path...)
	if err != nil || !ok {
		return err
	}
	for i, member := range from.members {
		if member.key == key {
			return t.cut(i, path...)
		}
	}
	return nil
}

// style is the file's line ending and one step of its indentation: what is before its
// first member, or two spaces when that is on the first line.
func (t *jsonText) style() (newline, unit string) {
	newline, unit = "\n", "  "
	if at := bytes.IndexByte(t.data, '\n'); at > 0 && t.data[at-1] == '\r' {
		newline = "\r\n"
	}
	if root := t.root(); len(root.members) > 0 {
		space := string(t.data[root.start+1 : root.members[0].start])
		if at := strings.LastIndexByte(space, '\n'); at >= 0 {
			unit = space[at+1:]
		}
	}
	return newline, unit
}

// spaced is whether the file writes a space after a colon.
func (t *jsonText) spaced() bool { return bytes.Contains(t.data, []byte(`": `)) }

// lineIndent is the whitespace the line holding offset starts with.
func (t *jsonText) lineIndent(offset int) string {
	line := bytes.LastIndexByte(t.data[:offset], '\n') + 1
	end := line
	for end < offset && (t.data[end] == ' ' || t.data[end] == '\t') {
		end++
	}
	return string(t.data[line:end])
}

func skipSpace(data []byte, at int) int {
	for at < len(data) && (data[at] == ' ' || data[at] == '\t' || data[at] == '\n' || data[at] == '\r') {
		at++
	}
	return at
}

// parseNode reads the value at offset and returns it with the offset after it. The data
// was already accepted by encoding/json, so nothing here reports a syntax error.
func parseNode(data []byte, at int) (jsonNode, int) {
	node := jsonNode{start: at}
	if at >= len(data) {
		return node, at
	}
	switch data[at] {
	case '{', '[':
		node.kind = data[at]
		closing := byte('}')
		if node.kind == '[' {
			closing = ']'
		}
		at = skipSpace(data, at+1)
		for at < len(data) && data[at] != closing {
			member := jsonMember{start: at}
			if node.kind == '{' {
				end := stringEnd(data, at)
				_ = json.Unmarshal(data[at:end], &member.key)
				at = skipSpace(data, skipSpace(data, end)+1)
			}
			member.value, at = parseNode(data, at)
			node.members = append(node.members, member)
			at = skipSpace(data, at)
			if at < len(data) && data[at] == ',' {
				at = skipSpace(data, at+1)
			}
		}
		at++
	case '"':
		at = stringEnd(data, at)
	default:
		for at < len(data) && !strings.ContainsRune(" \t\r\n,]}", rune(data[at])) {
			at++
		}
	}
	node.end = min(at, len(data))
	return node, node.end
}

// stringEnd is the offset after the string that starts at offset.
func stringEnd(data []byte, at int) int {
	for at++; at < len(data); at++ {
		switch data[at] {
		case '\\':
			at++
		case '"':
			return at + 1
		}
	}
	return len(data)
}
