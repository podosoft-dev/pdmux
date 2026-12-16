package check

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// session is a tool record written the way the CLI writes it: hook payloads,
// parsed, appended to a file and read back.
type session struct {
	t     *testing.T
	store activity.ToolRecord
	calls int
}

const sessionKey = "n-00000000000000000000000000000001"

func newSession(t *testing.T, profile string) *session {
	t.Helper()
	s := &session{t: t, store: activity.ToolRecord{Dir: t.TempDir() + "/hooks"}}
	if err := s.store.Mark(sessionKey, "p1", profile, time.Now()); err != nil {
		t.Fatal(err)
	}
	return s
}

func (s *session) hook(event, tool, input string) {
	s.t.Helper()
	payload := `{"session_id":"s","hook_event_name":"` + event + `","tool_name":"` + tool + `","tool_input":` + input + `,"tool_use_id":"toolu_` + strconv.Itoa(s.calls) + `"}`
	line, ok := activity.ParseToolHook("claude", []byte(payload), time.Now())
	if !ok {
		s.t.Fatalf("not read: %s", payload)
	}
	if err := s.store.Append(sessionKey, line, time.Now()); err != nil {
		s.t.Fatal(err)
	}
}

// call is a call that succeeded.
func (s *session) call(tool, input string) *session {
	s.t.Helper()
	s.calls++
	s.hook("PreToolUse", tool, input)
	s.hook("PostToolUse", tool, input)
	return s
}

// old is a call recorded by a hook that kept no input.
func (s *session) old(tool string) *session {
	s.t.Helper()
	s.calls++
	id := "toolu_" + strconv.Itoa(s.calls)
	for _, line := range []activity.ToolLine{{Kind: activity.LineStart, ID: id, Tool: tool}, {Kind: activity.LineEnd, ID: id, Tool: tool}} {
		line.At = time.Now().UnixMilli()
		if err := s.store.Append(sessionKey, line, time.Now()); err != nil {
			s.t.Fatal(err)
		}
	}
	return s
}

func (s *session) check(rule protocol.SessionCheckRule) protocol.SessionCheckVerdict {
	s.t.Helper()
	lines, err := s.store.Read(sessionKey, time.Now())
	if err != nil {
		s.t.Fatal(err)
	}
	return one(s.t, lines, rule)
}

func conditions(pairs ...string) *[]protocol.SessionCheckInput {
	var list []protocol.SessionCheckInput
	for i := 0; i < len(pairs); i += 2 {
		list = append(list, protocol.SessionCheckInput{Field: pairs[i], Pattern: pairs[i+1]})
	}
	return &list
}

// reviewed is the rule the conditions were made for: the code was reviewed, at
// medium or above.
func reviewed() protocol.SessionCheckRule {
	return protocol.SessionCheckRule{ID: "review", Kind: "ran", Tool: str("Skill"), Input: conditions("skill", `^code-review$`, "args", `^(medium|high|xhigh|max)\b`)}
}

const (
	reviewMedium = `{"skill":"code-review","args":"medium src"}`
	edit         = `{"file_path":"/w/a.go","old_string":"a","new_string":"b"}`
)

func TestInputConditions(t *testing.T) {
	t.Run("[TC-PDAUTO-116] a call counts once when its tool and every condition on its input match", func(t *testing.T) {
		expect(t, newSession(t, "claude").call("Skill", reviewMedium).check(reviewed()), true, ReasonRan, 1)
		twice := reviewed()
		twice.AtLeast = num(2)
		expect(t, newSession(t, "claude").call("Skill", reviewMedium).check(twice), false, ReasonNotRun, 1)
		expect(t, newSession(t, "claude").call("Skill", reviewMedium).call("Skill", `{"skill":"code-review","args":"max"}`).check(twice), true, ReasonRan, 2)
		// Another tool with the same input is another tool.
		expect(t, newSession(t, "claude").call("Task", reviewMedium).check(reviewed()), false, ReasonNotRun, 0)
	})

	t.Run("[TC-PDAUTO-117] a call of another skill does not count", func(t *testing.T) {
		expect(t, newSession(t, "claude").call("Skill", `{"skill":"dataviz","args":"medium"}`).check(reviewed()), false, ReasonNotRun, 0)
	})

	t.Run("[TC-PDAUTO-118] a call with a lower level, or with none, does not count", func(t *testing.T) {
		expect(t, newSession(t, "claude").call("Skill", `{"skill":"code-review","args":"low src"}`).call("Skill", `{"skill":"code-review"}`).check(reviewed()), false, ReasonNotRun, 0)
	})

	t.Run("[TC-PDAUTO-119] only calls after the last file change count when asked", func(t *testing.T) {
		rule := reviewed()
		rule.AfterLastChange = yes()
		expect(t, newSession(t, "claude").call("Skill", reviewMedium).call("Edit", edit).check(rule), false, ReasonNotAfterChange, 1)
		expect(t, newSession(t, "claude").call("Edit", edit).call("Skill", reviewMedium).check(rule), true, ReasonRan, 1)
	})

	t.Run("[TC-PDAUTO-120] didNot takes conditions too, and one matching call fails it", func(t *testing.T) {
		rule := protocol.SessionCheckRule{ID: "no-fetch", Kind: "didNot", Tool: str("WebFetch"), Input: conditions("url", `^https://internal\.example/`)}
		expect(t, newSession(t, "claude").call("WebFetch", `{"url":"https://example.com/","prompt":"p"}`).check(rule), true, ReasonNotCalled, 0)
		expect(t, newSession(t, "claude").call("WebFetch", `{"url":"https://internal.example/a","prompt":"p"}`).check(rule), false, ReasonCalled, 1)
	})

	t.Run("[TC-PDAUTO-127] a number and true or false compare as text, and a missing field does not match", func(t *testing.T) {
		rule := protocol.SessionCheckRule{ID: "deep", Kind: "ran", Tool: str("mcp__a__scan"), Input: conditions("depth", `^5$`, "fix", `^true$`)}
		expect(t, newSession(t, "claude").call("mcp__a__scan", `{"depth":5,"fix":true}`).check(rule), true, ReasonRan, 1)
		expect(t, newSession(t, "claude").call("mcp__a__scan", `{"depth":5,"fix":false}`).check(rule), false, ReasonNotRun, 0)
		expect(t, newSession(t, "claude").call("mcp__a__scan", `{"depth":5}`).check(rule), false, ReasonNotRun, 0)
		// Nor does it match a pattern that matches nothing at all.
		anything := protocol.SessionCheckRule{ID: "any", Kind: "ran", Tool: str("Skill"), Input: conditions("args", `.*`)}
		expect(t, newSession(t, "claude").call("Skill", `{"skill":"code-review"}`).check(anything), false, ReasonNotRun, 0)
	})

	t.Run("[TC-PDAGENT-395] ran cannot tell when a call that may match has no input recorded", func(t *testing.T) {
		expect(t, newSession(t, "claude").old("Skill").check(reviewed()), false, ReasonInputNotRecorded, 1)
		expect(t, newSession(t, "claude").old("Skill").call("Skill", `{"skill":"dataviz"}`).check(reviewed()), false, ReasonInputNotRecorded, 1)
		// A call that does match is enough, whatever else was made.
		expect(t, newSession(t, "claude").old("Skill").call("Skill", reviewMedium).check(reviewed()), true, ReasonRan, 1)
		// A rule with no condition reads an old line as before.
		plain := protocol.SessionCheckRule{ID: "any", Kind: "ran", Tool: str("Skill")}
		expect(t, newSession(t, "claude").old("Skill").check(plain), true, ReasonRan, 1)
	})

	t.Run("[TC-PDAGENT-396] didNot does not pass over a call whose input is not recorded", func(t *testing.T) {
		rule := protocol.SessionCheckRule{ID: "no-review", Kind: "didNot", Tool: str("Skill"), Input: conditions("skill", `^code-review$`)}
		expect(t, newSession(t, "claude").old("Skill").check(rule), false, ReasonInputNotRecorded, 1)
		expect(t, newSession(t, "claude").old("Skill").call("Skill", reviewMedium).check(rule), false, ReasonCalled, 1)
		expect(t, newSession(t, "claude").old("Task").check(rule), true, ReasonNotCalled, 0)
	})

	t.Run("[TC-PDAGENT-397] a value that was not kept whole is neither a match nor a difference", func(t *testing.T) {
		long := `{"skill":"code-review","args":"medium ` + strings.Repeat("x", 500) + `"}`
		expect(t, newSession(t, "claude").call("Skill", long).check(reviewed()), false, ReasonInputNotRecorded, 1)
		// What is recorded of the call already differs: nothing is left to ask.
		other := `{"skill":"dataviz","args":"medium ` + strings.Repeat("x", 500) + `"}`
		expect(t, newSession(t, "claude").call("Skill", other).check(reviewed()), false, ReasonNotRun, 0)
		// Whichever condition comes first.
		turned := protocol.SessionCheckRule{ID: "review", Kind: "ran", Tool: str("Skill"), Input: conditions("args", `medium`, "skill", `^code-review$`)}
		expect(t, newSession(t, "claude").call("Skill", other).check(turned), false, ReasonNotRun, 0)
	})

	t.Run("[TC-PDAGENT-400] the answer holds verdicts and counts, never the input", func(t *testing.T) {
		const secret = "SECRET-INPUT"
		s := newSession(t, "claude").call("Skill", `{"skill":"code-review","args":"medium `+secret+`"}`).call("WebFetch", `{"url":"https://x/`+secret+`"}`)
		lines, err := s.store.Read(sessionKey, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		rules := []protocol.SessionCheckRule{reviewed(), {ID: "fetch", Kind: "didNot", Tool: str("WebFetch"), Input: conditions("url", secret)}}
		result := protocol.NewSessionCheckResult()
		for _, rule := range rules {
			result.Verdicts = append(result.Verdicts, one(t, lines, rule))
		}
		encoded, err := json.Marshal(result)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(encoded), secret) || strings.Contains(string(encoded), "code-review") {
			t.Fatalf("%s", encoded)
		}
		if got := string(encoded); !strings.Contains(got, `"reason":"ran"`) || !strings.Contains(got, `"reason":"called"`) {
			t.Fatalf("%s", got)
		}
	})

	t.Run("[TC-PDAGENT-401] a Codex session has no record of its tools", func(t *testing.T) {
		if _, ok := activity.ParseToolHook("codex", []byte(`{"hook_event_name":"PreToolUse","tool_name":"Skill","tool_input":`+reviewMedium+`}`), time.Now()); ok {
			t.Fatal("a Codex hook was read")
		}
		expect(t, newSession(t, "codex").check(reviewed()), false, ReasonUnsupportedCLI, -1)
	})

	t.Run("[TC-PDAUTO-126] the agent refuses conditions on a shell call, and none or more than four", func(t *testing.T) {
		shell := protocol.SessionCheckRule{ID: "sh", Kind: "ran", Tool: str("Bash"), Input: conditions("command", `x`)}
		expect(t, newSession(t, "claude").call("Bash", `{"command":"x"}`).check(shell), false, ReasonRuleInvalid, -1)
		five := protocol.SessionCheckRule{ID: "five", Kind: "ran", Tool: str("Skill"), Input: conditions("a", "x", "b", "x", "c", "x", "d", "x", "e", "x")}
		expect(t, newSession(t, "claude").call("Skill", reviewMedium).check(five), false, ReasonRuleInvalid, -1)
		none := protocol.SessionCheckRule{ID: "none", Kind: "didNot", Tool: str("Skill"), Input: conditions()}
		none.Input = &[]protocol.SessionCheckInput{}
		expect(t, newSession(t, "claude").check(none), false, ReasonRuleInvalid, -1)
		bad := protocol.SessionCheckRule{ID: "bad", Kind: "didNot", Tool: str("Skill"), Input: conditions("skill", `(?=x)`)}
		expect(t, newSession(t, "claude").check(bad), false, ReasonPatternInvalid, -1)
	})
}
