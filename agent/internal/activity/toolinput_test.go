package activity

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// hookStart parses the PreToolUse payload of a call with input as raw JSON.
func hookStart(t *testing.T, tool, input string) ToolLine {
	t.Helper()
	payload := `{"session_id":"s","hook_event_name":"PreToolUse","tool_name":"` + tool + `","tool_input":` + input + `,"tool_use_id":"toolu_1"}`
	line, ok := ParseToolHook("claude", []byte(payload), time.UnixMilli(1))
	if !ok || line.Kind != LineStart {
		t.Fatalf("line = %+v, %v", line, ok)
	}
	return line
}

func quoted(text string) string {
	encoded, _ := json.Marshal(text)
	return string(encoded)
}

func expectField(t *testing.T, in *ToolInput, name, value string, state FieldState) {
	t.Helper()
	if got, at := in.Field(name); got != value || at != state {
		t.Fatalf("%s = %.40q, %v, want %.40q, %v", name, got, at, value, state)
	}
}

func TestToolInput(t *testing.T) {
	t.Run("[TC-PDAUTO-127] numbers and booleans are kept as text, null and a missing field are no field", func(t *testing.T) {
		in := hookStart(t, "Skill", `{"skill":"code-review","depth":5,"ratio":1.50,"fix":true,"dry":false,"note":null}`).Input
		expectField(t, in, "skill", "code-review", FieldKept)
		expectField(t, in, "depth", "5", FieldKept)
		expectField(t, in, "ratio", "1.50", FieldKept)
		expectField(t, in, "fix", "true", FieldKept)
		expectField(t, in, "dry", "false", FieldKept)
		expectField(t, in, "note", "", FieldAbsent)
		expectField(t, in, "args", "", FieldAbsent)
		expectField(t, hookStart(t, "Skill", `{}`).Input, "skill", "", FieldAbsent)
	})

	t.Run("[TC-PDAGENT-398] a value is kept whole up to 500 code points, else by name only", func(t *testing.T) {
		// The last character is outside the basic plane: 500 of them are 500, however they are stored.
		fits := strings.Repeat("a", 499) + "😀"
		in := hookStart(t, "WebFetch", `{"url":`+quoted(fits)+`,"prompt":`+quoted(fits+"😀")+`}`).Input
		expectField(t, in, "url", fits, FieldKept)
		expectField(t, in, "prompt", "", FieldUnknown)
		if encoded, _ := json.Marshal(in); strings.Count(string(encoded), "a") > 499+20 {
			t.Fatalf("the long value is in the line: %d bytes", len(encoded))
		}
	})

	t.Run("[TC-PDAGENT-398] a call keeps 16 fields and 2000 characters together, the rest by name", func(t *testing.T) {
		var fields []string
		for i := range 40 {
			fields = append(fields, fmt.Sprintf(`"f%02d":"x"`, i))
		}
		in := hookStart(t, "mcp__a__b", `{`+strings.Join(fields, ",")+`}`).Input
		if len(in.Values) != 16 || len(in.Partial) != 16 || !in.More {
			t.Fatalf("values %d, partial %d, more %v", len(in.Values), len(in.Partial), in.More)
		}
		expectField(t, in, "f15", "x", FieldKept)
		expectField(t, in, "f16", "", FieldUnknown)
		// Past the names too, nothing is said to be absent.
		expectField(t, in, "f39", "", FieldUnknown)

		in = hookStart(t, "mcp__a__b", `{"a":`+quoted(strings.Repeat("😀", 500))+`,"b":`+quoted(strings.Repeat("b", 500))+`,"c":`+quoted(strings.Repeat("c", 500))+`,"d":`+quoted(strings.Repeat("d", 499))+`,"e":"ee","f":"f"}`).Input
		total := 0
		for _, value := range in.Values {
			total += utf8.RuneCountInString(value)
		}
		if total != 2000 {
			t.Fatalf("total = %d", total)
		}
		expectField(t, in, "e", "", FieldUnknown)
		expectField(t, in, "f", "f", FieldKept)
	})

	t.Run("[TC-PDAGENT-397] a list, an object and an input that was cut are not read as a missing field", func(t *testing.T) {
		in := hookStart(t, "mcp__a__b", `{"labels":["x"],"options":{"deep":[{"a":1}]},"after":"kept"}`).Input
		expectField(t, in, "labels", "", FieldUnknown)
		expectField(t, in, "options", "", FieldUnknown)
		expectField(t, in, "after", "kept", FieldKept)

		// A hook reads at most 1 MiB of its payload.
		cut, ok := ParseToolHook("claude", []byte(`{"hook_event_name":"PreToolUse","tool_name":"Skill","tool_input":{"skill":"code-review","args":"medi`), time.UnixMilli(1))
		if !ok {
			t.Fatal("a cut payload is still a call")
		}
		expectField(t, cut.Input, "skill", "code-review", FieldKept)
		expectField(t, cut.Input, "args", "", FieldUnknown)
		before, ok := ParseToolHook("claude", []byte(`{"hook_event_name":"PreToolUse","tool_name":"Skill"`), time.UnixMilli(1))
		if !ok {
			t.Fatal("a cut payload is still a call")
		}
		expectField(t, before.Input, "skill", "", FieldUnknown)
		// A field named twice is the last one, as the CLI reads it.
		expectField(t, hookStart(t, "Skill", `{"skill":"code-review","skill":"dataviz"}`).Input, "skill", "dataviz", FieldKept)
	})

	t.Run("[TC-PDAGENT-399] what a tool writes into a file is never kept, its path is", func(t *testing.T) {
		const content = "FILE-CONTENT"
		for tool, input := range map[string]string{
			"Write":                      `{"file_path":"/w/a.go","content":"FILE-CONTENT"}`,
			"Edit":                       `{"file_path":"/w/a.go","old_string":"FILE-CONTENT 1","new_string":"FILE-CONTENT 2","replace_all":false}`,
			"MultiEdit":                  `{"file_path":"/w/a.go","edits":[{"old_string":"FILE-CONTENT","new_string":"b"}]}`,
			"NotebookEdit":               `{"notebook_path":"/w/a.go","new_source":"FILE-CONTENT","cell_id":"FILE-CONTENT"}`,
			"mcp__filesystem__write":     `{"path":"/w/a.go","content":"FILE-CONTENT"}`,
			"mcp__editor__str_replace":   `{"path":"/w/a.go","oldText":"FILE-CONTENT","newText":"FILE-CONTENT","file_text":"FILE-CONTENT","new-str":"FILE-CONTENT"}`,
			"mcp__github__create_commit": `{"path":"/w/a.go","files":[{"content":"FILE-CONTENT"}],"patch":"FILE-CONTENT"}`,
		} {
			line := hookStart(t, tool, input)
			encoded, err := json.Marshal(line)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(encoded), content) || !strings.Contains(string(encoded), "/w/a.go") {
				t.Fatalf("%s: %s", tool, encoded)
			}
		}
		in := hookStart(t, "Edit", `{"file_path":"/w/a.go","new_string":"x","replace_all":true}`).Input
		expectField(t, in, "file_path", "/w/a.go", FieldKept)
		expectField(t, in, "new_string", "", FieldUnknown)
		expectField(t, in, "replace_all", "", FieldUnknown)
		// A field named as a credential is left out the same way.
		in = hookStart(t, "mcp__a__login", `{"user":"u","password":"CREDENTIAL","apiKey":"CREDENTIAL","access_token":"CREDENTIAL"}`).Input
		if encoded, _ := json.Marshal(in); strings.Contains(string(encoded), "CREDENTIAL") {
			t.Fatalf("%s", encoded)
		}
		expectField(t, in, "password", "", FieldUnknown)
	})

	t.Run("[TC-PDAGENT-481] an access, secret or signing key, a pwd, a jwt and an otp are kept by name only", func(t *testing.T) {
		for _, name := range []string{"secret_access_key", "AWS_SECRET_ACCESS_KEY", "access_key", "accessKey", "secret_key", "client-secret-key", "signing_key", "webhookSigningKey", "pwd", "db_pwd", "jwt", "session_jwt", "otp", "totp"} {
			in := hookStart(t, "mcp__a__login", fmt.Sprintf(`{"user":"u",%q:"CREDENTIAL"}`, name)).Input
			if encoded, _ := json.Marshal(in); strings.Contains(string(encoded), "CREDENTIAL") {
				t.Fatalf("%s: %s", name, encoded)
			}
			expectField(t, in, name, "", FieldUnknown)
			expectField(t, in, "user", "u", FieldKept)
		}
		// A name that only looks like one of them is a field like any other.
		for _, name := range []string{"key", "hotkey", "cwd", "access", "signing", "option"} {
			expectField(t, hookStart(t, "mcp__a__login", fmt.Sprintf(`{%q:"v"}`, name)).Input, name, "v", FieldKept)
		}
	})

	t.Run("[TC-PDAGENT-398] a shell call keeps its command line and no input, and the file is the user's own", func(t *testing.T) {
		line := hookStart(t, "Bash", `{"command":"bun test","description":"run"}`)
		if line.Command != "bun test" || line.Input != nil {
			t.Fatalf("line = %+v", line)
		}
		dir := filepath.Join(t.TempDir(), "hooks")
		records := ToolRecord{Dir: dir}
		now := time.UnixMilli(1)
		if err := records.Append("n-0000", hookStart(t, "Skill", `{"skill":"code-review"}`), now); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(filepath.Join(dir, "n-0000.tools"))
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("mode %v, %v", info, err)
		}
		lines, err := records.Read("n-0000", now)
		if err != nil || len(lines) != 1 {
			t.Fatalf("%+v, %v", lines, err)
		}
		expectField(t, lines[0].Input, "skill", "code-review", FieldKept)
		// Kept for a day, as the command lines are.
		if lines, err := records.Read("n-0000", now.Add(ToolRecordMaxAge+time.Millisecond)); err != nil || len(lines) != 0 {
			t.Fatalf("%+v, %v", lines, err)
		}
	})
}
