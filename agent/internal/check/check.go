// Package check answers a session check: whether rules about what a session
// did hold, judged on this host, and answered as verdicts only.
//
// Two kinds of evidence, of different strength:
//
//   - `ran` and `didNot` read the session's tool record (activity.ToolRecord),
//     which the AI CLI's hook feeds. A session can run the hook command itself
//     with a payload of its choosing, so these catch the mistakes of a session
//     that means well and are no security boundary.
//   - `git` rules are measured here, with read-only git in the session's
//     working folder.
//
// ⚠ A VERDICT CARRIES A REASON CODE AND A COUNT, NEVER A COMMAND, A PATH, A
// BRANCH NAME OR ANY OUTPUT. Nothing from the record leaves the host.
package check

import (
	"context"
	"errors"
	"regexp"
	"regexp/syntax"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// Reasons a verdict gives (SESSION_CHECK_REASONS in the contract).
const (
	ReasonRan            = "ran"
	ReasonNotRun         = "not-run"
	ReasonFailed         = "failed"
	ReasonNotAfterChange = "not-after-change"
	ReasonNotCalled      = "not-called"
	ReasonCalled         = "called"

	ReasonBranchMatches       = "branch-matches"
	ReasonBranchDiffers       = "branch-differs"
	ReasonDetached            = "detached"
	ReasonClean               = "clean"
	ReasonDirty               = "dirty"
	ReasonAheadInRange        = "ahead-in-range"
	ReasonAheadOutOfRange     = "ahead-out-of-range"
	ReasonBaseUnknown         = "base-unknown"
	ReasonRemoteBranchPresent = "remote-branch-present"
	ReasonRemoteBranchAbsent  = "remote-branch-absent"
	ReasonRemoteUnreachable   = "remote-unreachable"
	ReasonNotARepository      = "not-a-repository"
	ReasonNoFolder            = "no-folder"
	ReasonGitFailed           = "git-failed"

	ReasonNoHook            = "no-hook"
	ReasonUnsupportedCLI    = "unsupported-cli"
	ReasonPromptNotRecorded = "prompt-not-recorded"
	ReasonRecordUnreadable  = "record-unreadable"
	ReasonInputNotRecorded  = "input-not-recorded"

	ReasonRuleInvalid    = "rule-invalid"
	ReasonPatternInvalid = "pattern-invalid"
	ReasonTimeLimit      = "time-limit"
)

// recordedProfile is the one AI profile whose hooks feed the tool record.
const recordedProfile = "claude"

// patternProgramMax bounds a compiled pattern. A 200-character pattern of
// nested counted repeats (`(a{100}){100}`) compiles to a program far past it,
// and RE2 runs in time linear in the program as well as in the text.
const patternProgramMax = 4000

// Verdict builds a verdict.
func Verdict(id string, passed bool, reason string, count *int) protocol.SessionCheckVerdict {
	return protocol.SessionCheckVerdict{ID: id, Passed: passed, Reason: reason, Count: count}
}

func counted(n int) *int { return &n }

// Compile reads a rule's pattern, refusing one whose program is too large.
func Compile(pattern string) (*regexp.Regexp, error) {
	if pattern == "" || len([]rune(pattern)) > protocol.SessionCheckLimitsPattern {
		return nil, errors.New("pattern length")
	}
	parsed, err := syntax.Parse(pattern, syntax.Perl)
	if err != nil {
		return nil, err
	}
	program, err := syntax.Compile(parsed.Simplify())
	if err != nil {
		return nil, err
	}
	if len(program.Inst) > patternProgramMax {
		return nil, errors.New("pattern too large")
	}
	return regexp.Compile(pattern)
}

// Call is one tool call after a prompt: the line it started on, and the line it
// ended on (-1 when no end was recorded: interrupted, or still running).
type Call struct {
	Tool, Command string
	Input         *activity.ToolInput
	Start, End    int
	Failed        bool
}

func (c Call) ok() bool { return c.End >= 0 && !c.Failed }

// change is whether the call may have changed a file: a change tool that
// succeeded, or whose outcome is unknown.
func (c Call) change() bool {
	return activity.ChangeTools[c.Tool] && (c.End < 0 || !c.Failed)
}

// changedAt is the line after which the change is done.
func (c Call) changedAt() int {
	if c.End >= 0 {
		return c.End
	}
	return c.Start
}

// Since finds the prompt of the dispatch in a record: the index of its last
// mark, and the profile it went to.
func Since(lines []activity.ToolLine, dispatch string) (int, string, bool) {
	for i := len(lines) - 1; i >= 0; i-- {
		if lines[i].Kind == activity.LineMark && lines[i].Dispatch == dispatch {
			return i, lines[i].Profile, true
		}
	}
	return 0, "", false
}

// Calls are the calls that started after the line from, in order. An end pairs
// with its start by id; an end whose start came before from belongs to a call
// of an earlier prompt, and an end that names no call is a call of its own.
func Calls(lines []activity.ToolLine, from int) ([]Call, bool) {
	var calls []Call
	open := map[string]int{}
	heard := false
	for i := from + 1; i < len(lines); i++ {
		line := lines[i]
		switch line.Kind {
		case activity.LineHook:
			heard = true
		case activity.LineStart:
			heard = true
			calls = append(calls, Call{Tool: line.Tool, Command: line.Command, Input: line.Input, Start: i, End: -1})
			if line.ID != "" {
				open[line.ID] = len(calls) - 1
			}
		case activity.LineEnd:
			heard = true
			if line.ID == "" {
				calls = append(calls, Call{Tool: line.Tool, Command: line.Command, Input: line.Input, Start: i, End: i, Failed: line.Failed})
				continue
			}
			if at, ok := open[line.ID]; ok {
				calls[at].End, calls[at].Failed = i, line.Failed
				delete(open, line.ID)
			}
		}
	}
	return calls, heard
}

// Record is a session's tool record as a check reads it.
type Record struct {
	Lines []activity.ToolLine
	// Err is why it could not be read; nil for a record that is merely empty.
	Err error
}

// recordState is what a record says about the prompt a check counts from.
type recordState struct {
	calls  []Call
	reason string
}

func (r Record) after(since string) recordState {
	if r.Err != nil {
		return recordState{reason: ReasonRecordUnreadable}
	}
	if since == "" {
		return recordState{reason: ReasonRuleInvalid}
	}
	from, profile, ok := Since(r.Lines, since)
	if !ok {
		return recordState{reason: ReasonPromptNotRecorded}
	}
	calls, heard := Calls(r.Lines, from)
	if !heard {
		if profile != "" && profile != recordedProfile {
			return recordState{reason: ReasonUnsupportedCLI}
		}
		return recordState{reason: ReasonNoHook}
	}
	return recordState{calls: calls}
}

// matcher is a rule's tool, command and conditions on the input.
type matcher struct {
	tool    string
	command *regexp.Regexp
	input   []inputCondition
}

type inputCondition struct {
	field   string
	pattern *regexp.Regexp
}

// matched is whether a call is one a rule means. cannotTell is a call that may
// be: nothing recorded of it differs, and a value a condition reads is not in
// the record whole.
type matched int

const (
	differs matched = iota
	matches
	cannotTell
)

func (m matcher) match(call Call) matched {
	if call.Tool != m.tool {
		return differs
	}
	if m.command != nil && (call.Command == "" || !m.command.MatchString(call.Command)) {
		return differs
	}
	result := matches
	for _, condition := range m.input {
		switch value, state := call.Input.Field(condition.field); state {
		case activity.FieldUnknown:
			result = cannotTell
		case activity.FieldAbsent:
			return differs
		default:
			if !condition.pattern.MatchString(value) {
				return differs
			}
		}
	}
	return result
}

func matcherOf(rule protocol.SessionCheckRule) (matcher, string) {
	if rule.Tool == nil || *rule.Tool == "" {
		return matcher{}, ReasonRuleInvalid
	}
	m := matcher{tool: *rule.Tool}
	if rule.Command != nil {
		pattern, err := Compile(*rule.Command)
		if err != nil {
			return matcher{}, ReasonPatternInvalid
		}
		m.command = pattern
	}
	if rule.Input != nil {
		// A shell call's input is its command line, and the record keeps no other.
		if m.tool == "Bash" || len(*rule.Input) == 0 || len(*rule.Input) > protocol.SessionCheckLimitsInputs {
			return matcher{}, ReasonRuleInvalid
		}
		for _, condition := range *rule.Input {
			pattern, err := Compile(condition.Pattern)
			if err != nil {
				return matcher{}, ReasonPatternInvalid
			}
			m.input = append(m.input, inputCondition{field: condition.Field, pattern: pattern})
		}
	}
	return m, ""
}

func expired(ctx context.Context) bool { return ctx.Err() != nil }

// ran: a matching call succeeded at least atLeast times since the prompt (and
// with afterLastChange, after the last file change). Short of that, a call that
// may be a matching one makes it "cannot tell" rather than "no".
func ran(ctx context.Context, rule protocol.SessionCheckRule, state recordState) protocol.SessionCheckVerdict {
	m, invalid := matcherOf(rule)
	if invalid != "" {
		return Verdict(rule.ID, false, invalid, nil)
	}
	if state.reason != "" {
		return Verdict(rule.ID, false, state.reason, nil)
	}
	atLeast := 1
	if rule.AtLeast != nil {
		atLeast = *rule.AtLeast
	}
	after := -1
	if rule.AfterLastChange != nil && *rule.AfterLastChange {
		for _, call := range state.calls {
			if call.change() && call.changedAt() > after {
				after = call.changedAt()
			}
		}
	}
	passed, failed, before, unsure := 0, 0, 0, 0
	for _, call := range state.calls {
		if expired(ctx) {
			return Verdict(rule.ID, false, ReasonTimeLimit, nil)
		}
		match := m.match(call)
		if match == differs {
			continue
		}
		switch {
		case match == cannotTell:
			unsure++
		case call.Start < after:
			if call.ok() {
				before++
			}
		case call.ok():
			passed++
		case call.End >= 0:
			failed++
		}
	}
	switch {
	case passed >= atLeast:
		return Verdict(rule.ID, true, ReasonRan, counted(passed))
	case unsure > 0:
		return Verdict(rule.ID, false, ReasonInputNotRecorded, counted(unsure))
	case failed > 0:
		return Verdict(rule.ID, false, ReasonFailed, counted(failed))
	case before > 0:
		return Verdict(rule.ID, false, ReasonNotAfterChange, counted(before))
	}
	return Verdict(rule.ID, false, ReasonNotRun, counted(passed))
}

// didNot: no matching call since the prompt, however it ended, and none that may
// be one.
func didNot(ctx context.Context, rule protocol.SessionCheckRule, state recordState) protocol.SessionCheckVerdict {
	m, invalid := matcherOf(rule)
	if invalid != "" {
		return Verdict(rule.ID, false, invalid, nil)
	}
	if state.reason != "" {
		return Verdict(rule.ID, false, state.reason, nil)
	}
	found, unsure := 0, 0
	for _, call := range state.calls {
		if expired(ctx) {
			return Verdict(rule.ID, false, ReasonTimeLimit, nil)
		}
		switch m.match(call) {
		case matches:
			found++
		case cannotTell:
			unsure++
		}
	}
	if found > 0 {
		return Verdict(rule.ID, false, ReasonCalled, counted(found))
	}
	if unsure > 0 {
		return Verdict(rule.ID, false, ReasonInputNotRecorded, counted(unsure))
	}
	return Verdict(rule.ID, true, ReasonNotCalled, counted(0))
}

// Session is what a check needs of the session it checks.
type Session struct {
	Record Record
	// Git measures git rules in the session's working folder; nil when the
	// session has none this agent can read.
	Git *Git
	// Run is the note a clean rule with scope "run" compares with.
	Run RunNote
}

// Evaluate answers every rule, in order. Rules left when ctx ends answer
// time-limit.
func Evaluate(ctx context.Context, session Session, since string, rules []protocol.SessionCheckRule) []protocol.SessionCheckVerdict {
	verdicts := make([]protocol.SessionCheckVerdict, 0, len(rules))
	var state *recordState
	for _, rule := range rules {
		if expired(ctx) {
			verdicts = append(verdicts, Verdict(rule.ID, false, ReasonTimeLimit, nil))
			continue
		}
		switch rule.Kind {
		case "ran", "didNot":
			if state == nil {
				read := session.Record.after(since)
				state = &read
			}
			if rule.Kind == "ran" {
				verdicts = append(verdicts, ran(ctx, rule, *state))
			} else {
				verdicts = append(verdicts, didNot(ctx, rule, *state))
			}
		case "git":
			if rule.Scope != nil && *rule.Scope == ScopeRun && rule.Test != nil && *rule.Test == "clean" {
				// Measured in the folder the note was taken in, wherever the
				// session is now.
				verdicts = append(verdicts, runChanges(ctx, rule, session.Run))
				continue
			}
			if session.Git == nil {
				verdicts = append(verdicts, Verdict(rule.ID, false, ReasonNoFolder, nil))
				continue
			}
			verdicts = append(verdicts, session.Git.Evaluate(ctx, rule))
		default:
			verdicts = append(verdicts, Verdict(rule.ID, false, ReasonRuleInvalid, nil))
		}
	}
	return verdicts
}

// validRef refuses what a ref pattern lets through and git would read as more
// than a name: a range, a reflog lookup.
func validRef(ref string) bool {
	return ref != "" && !strings.Contains(ref, "..") && !strings.HasSuffix(ref, "/") && !strings.HasSuffix(ref, ".lock")
}

// remaining is how long a call may take: what is left of ctx, within limit.
func remaining(ctx context.Context, limit time.Duration) int {
	deadline, ok := ctx.Deadline()
	if !ok {
		return int(limit / time.Millisecond)
	}
	left := time.Until(deadline)
	if left > limit {
		left = limit
	}
	if left < time.Millisecond {
		left = time.Millisecond
	}
	return int(left / time.Millisecond)
}
