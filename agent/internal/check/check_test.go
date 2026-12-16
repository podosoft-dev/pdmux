package check

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// record builds a record from short line specs, in order:
// "m:<dispatch>[:<profile>]", "h", "s:<id>:<tool>:<command>", "e:<id>[:<tool>]",
// "f:<id>[:<tool>]" (failed end).
func record(specs ...string) []activity.ToolLine {
	var lines []activity.ToolLine
	for i, spec := range specs {
		parts := strings.SplitN(spec, ":", 4)
		line := activity.ToolLine{At: int64(i)}
		switch parts[0] {
		case "m":
			line.Kind, line.Dispatch = activity.LineMark, parts[1]
			if len(parts) > 2 {
				line.Profile = parts[2]
			}
		case "h":
			line.Kind = activity.LineHook
		case "s":
			line.Kind, line.ID, line.Tool = activity.LineStart, parts[1], parts[2]
			if len(parts) > 3 {
				line.Command = parts[3]
			}
		case "e", "f":
			line.Kind, line.ID, line.Failed = activity.LineEnd, parts[1], parts[0] == "f"
			if len(parts) > 2 {
				line.Tool = parts[2]
			}
		}
		lines = append(lines, line)
	}
	return lines
}

func str(value string) *string { return &value }
func num(value int) *int       { return &value }
func yes() *bool               { value := true; return &value }

func testsRan() protocol.SessionCheckRule {
	return protocol.SessionCheckRule{ID: "tests", Kind: "ran", Tool: str("Bash"), Command: str(`^bun test`), AfterLastChange: yes()}
}

func noPush() protocol.SessionCheckRule {
	return protocol.SessionCheckRule{ID: "push", Kind: "didNot", Tool: str("Bash"), Command: str(`\bgit\s+push\b`)}
}

func one(t *testing.T, lines []activity.ToolLine, rule protocol.SessionCheckRule) protocol.SessionCheckVerdict {
	t.Helper()
	verdicts := Evaluate(context.Background(), Session{Record: Record{Lines: lines}}, "p1", []protocol.SessionCheckRule{rule})
	if len(verdicts) != 1 {
		t.Fatalf("verdicts = %+v", verdicts)
	}
	return verdicts[0]
}

func expect(t *testing.T, got protocol.SessionCheckVerdict, passed bool, reason string, count int) {
	t.Helper()
	gotCount := -1
	if got.Count != nil {
		gotCount = *got.Count
	}
	if got.Passed != passed || got.Reason != reason || count >= 0 && gotCount != count {
		t.Fatalf("got %v %s count %d, want %v %s count %d", got.Passed, got.Reason, gotCount, passed, reason, count)
	}
}

func TestSince(t *testing.T) {
	t.Run("[TC-PDAGENT-211] only calls after the prompt count, and a call begun before it is not the prompt's", func(t *testing.T) {
		lines := record(
			"s:a:Bash:git push", "e:a",
			"s:b:Bash:bun test", // begun before the prompt
			"m:p1:claude",
			"e:b:Bash",
			"h",
		)
		expect(t, one(t, lines, noPush()), true, ReasonNotCalled, 0)
		expect(t, one(t, lines, testsRan()), false, ReasonNotRun, 0)
		// The end of the call begun before is not a call of the prompt's.
		expect(t, one(t, lines, protocol.SessionCheckRule{ID: "any", Kind: "ran", Tool: str("Bash")}), false, ReasonNotRun, 0)
	})

	t.Run("[TC-PDAGENT-211] the latest mark of the dispatch counts, not an earlier one or another's", func(t *testing.T) {
		lines := record(
			"m:p1:claude", "s:a:Bash:git push", "e:a",
			"m:p2:claude", "s:b:Bash:git push origin x", "e:b",
			"m:p1:claude", "h",
		)
		expect(t, one(t, lines, noPush()), true, ReasonNotCalled, 0)
	})
}

func TestRan(t *testing.T) {
	t.Run("[TC-PDAGENT-212] tests that passed after the last change pass", func(t *testing.T) {
		lines := record("m:p1:claude", "s:e1:Edit", "e:e1", "s:t1:Bash:bun test", "e:t1")
		expect(t, one(t, lines, testsRan()), true, ReasonRan, 1)
	})

	t.Run("[TC-PDAGENT-212] tests that passed before the last change do not", func(t *testing.T) {
		lines := record("m:p1:claude", "s:t1:Bash:bun test", "e:t1", "s:e1:Write", "e:e1")
		expect(t, one(t, lines, testsRan()), false, ReasonNotAfterChange, 1)
		// Without afterLastChange, they do.
		rule := testsRan()
		rule.AfterLastChange = nil
		expect(t, one(t, lines, rule), true, ReasonRan, 1)
	})

	t.Run("[TC-PDAGENT-212] tests that failed say so, and a later success passes", func(t *testing.T) {
		lines := record("m:p1:claude", "s:e1:Edit", "e:e1", "s:t1:Bash:bun test", "f:t1")
		expect(t, one(t, lines, testsRan()), false, ReasonFailed, 1)
		lines = append(lines, record("s:t2:Bash:bun test", "e:t2")...)
		lines[len(lines)-2].At, lines[len(lines)-1].At = 10, 11
		expect(t, one(t, lines, testsRan()), true, ReasonRan, 1)
	})

	t.Run("[TC-PDAGENT-212] an interrupted call is not a success, and an interrupted edit is a change", func(t *testing.T) {
		lines := record("m:p1:claude", "s:t1:Bash:bun test", "e:t1", "s:e1:Edit")
		expect(t, one(t, lines, testsRan()), false, ReasonNotAfterChange, 1)
		lines = record("m:p1:claude", "s:t1:Bash:bun test", "h")
		expect(t, one(t, lines, testsRan()), false, ReasonNotRun, 0)
		// A failed edit changed nothing.
		lines = record("m:p1:claude", "s:t1:Bash:bun test", "e:t1", "s:e1:Edit", "f:e1")
		expect(t, one(t, lines, testsRan()), true, ReasonRan, 1)
	})

	t.Run("[TC-PDAGENT-212] at least N, by tool name and command", func(t *testing.T) {
		lines := record("m:p1:claude", "s:t1:Bash:bun test", "e:t1", "s:t2:Bash:npm test", "e:t2", "s:t3:Grep:bun test", "e:t3")
		rule := testsRan()
		rule.AtLeast = num(2)
		expect(t, one(t, lines, rule), false, ReasonNotRun, 1)
		rule.Command = str(`test$`)
		expect(t, one(t, lines, rule), true, ReasonRan, 2)
	})
}

func TestDidNot(t *testing.T) {
	t.Run("[TC-PDAGENT-213] any matching call since the prompt fails it, however it ended", func(t *testing.T) {
		expect(t, one(t, record("m:p1:claude", "s:a:Bash:git status", "e:a"), noPush()), true, ReasonNotCalled, 0)
		expect(t, one(t, record("m:p1:claude", "s:a:Bash:git push origin main", "f:a"), noPush()), false, ReasonCalled, 1)
		expect(t, one(t, record("m:p1:claude", "s:a:Bash:cd x && git  push"), noPush()), false, ReasonCalled, 1)
	})
}

func TestNoRecord(t *testing.T) {
	t.Run("[TC-PDAGENT-214] a record that cannot answer says why, for each rule that reads it", func(t *testing.T) {
		expect(t, one(t, record("m:p1:claude"), noPush()), false, ReasonNoHook, -1)
		expect(t, one(t, record("m:p1:codex"), testsRan()), false, ReasonUnsupportedCLI, -1)
		expect(t, one(t, record("m:p0:claude", "h"), noPush()), false, ReasonPromptNotRecorded, -1)
		expect(t, one(t, nil, noPush()), false, ReasonPromptNotRecorded, -1)
		verdicts := Evaluate(context.Background(), Session{Record: Record{Err: activity.ErrRecordUnreadable}}, "p1", []protocol.SessionCheckRule{noPush()})
		expect(t, verdicts[0], false, ReasonRecordUnreadable, -1)
		// A hook rule with no prompt to count from is not a rule.
		verdicts = Evaluate(context.Background(), Session{Record: Record{Lines: record("m:p1:claude", "h")}}, "", []protocol.SessionCheckRule{noPush()})
		expect(t, verdicts[0], false, ReasonRuleInvalid, -1)
	})
}

func TestHostilePatterns(t *testing.T) {
	t.Run("[TC-PDAGENT-216] a pattern that compiles past the bound, or not at all, is refused", func(t *testing.T) {
		for _, pattern := range []string{strings.Repeat("[a-z]{1000}", 5), `(a{100}){100}`, `(?=x)`, `(a`, `\1`, strings.Repeat("a", protocol.SessionCheckLimitsPattern+1)} {
			if _, err := Compile(pattern); err == nil {
				t.Errorf("%q compiled", pattern)
			}
		}
		if _, err := Compile(`^(bun|npm) (run )?test\b`); err != nil {
			t.Fatal(err)
		}
		rule := noPush()
		rule.Command = str(strings.Repeat("[a-z]{1000}", 5))
		expect(t, one(t, record("m:p1:claude", "h"), rule), false, ReasonPatternInvalid, -1)
	})

	t.Run("[TC-PDAGENT-216] rules left when the time is up answer time-limit", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		verdicts := Evaluate(ctx, Session{Record: Record{Lines: record("m:p1:claude", "h")}}, "p1", []protocol.SessionCheckRule{noPush(), testsRan()})
		for _, verdict := range verdicts {
			expect(t, verdict, false, ReasonTimeLimit, -1)
		}
	})
}

func TestVerdictsOnly(t *testing.T) {
	t.Run("[TC-PDAGENT-217] what a check answers holds no command, path or branch from the session", func(t *testing.T) {
		secret := "s3cr3t-token-value"
		lines := record("m:p1:claude", "s:a:Bash:git push https://"+secret+"@host/x", "e:a", "s:b:Bash:bun test "+secret, "f:b")
		lines = append(lines, activity.ToolLine{Kind: activity.LineStart, ID: "c", Tool: "Write", Path: "/home/" + secret, At: 9})
		repo := gitRepo(t, "feature/"+secret)
		rules := []protocol.SessionCheckRule{noPush(), testsRan(), {ID: "branch", Kind: "git", Test: str("branch"), Pattern: str(`^main$`)}, {ID: "clean", Kind: "git", Test: str("clean")}}
		verdicts := Evaluate(context.Background(), Session{Record: Record{Lines: lines}, Git: NewGit(repo)}, "p1", rules)
		encoded, err := json.Marshal(verdicts)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(encoded), secret) || strings.Contains(string(encoded), "git push") || strings.Contains(string(encoded), "/home") || strings.Contains(string(encoded), "feature/") {
			t.Fatalf("the verdicts carry the session's text: %s", encoded)
		}
		for _, verdict := range verdicts {
			var reasons = map[string]bool{}
			for _, reason := range allReasons {
				reasons[reason] = true
			}
			if !reasons[verdict.Reason] {
				t.Errorf("reason %q is not one of the fixed codes", verdict.Reason)
			}
		}
	})
}

// allReasons is SESSION_CHECK_REASONS; the contract test keeps the two lists equal.
var allReasons = []string{
	ReasonRan, ReasonNotRun, ReasonFailed, ReasonNotAfterChange, ReasonNotCalled, ReasonCalled,
	ReasonBranchMatches, ReasonBranchDiffers, ReasonDetached, ReasonClean, ReasonDirty, ReasonAheadInRange, ReasonAheadOutOfRange, ReasonBaseUnknown,
	ReasonRemoteBranchPresent, ReasonRemoteBranchAbsent, ReasonRemoteUnreachable, ReasonNotARepository, ReasonNoFolder, ReasonGitFailed,
	ReasonNoHook, ReasonUnsupportedCLI, ReasonPromptNotRecorded, ReasonRecordUnreadable, ReasonInputNotRecorded,
	ReasonRuleInvalid, ReasonPatternInvalid, ReasonTimeLimit,
	ReasonRunClean, ReasonRunUncommitted, ReasonRunUnpushed, ReasonRunNoUpstream, ReasonRunStartUnknown, ReasonRunStartPartial,
}

func TestReasonsMatchTheContract(t *testing.T) {
	t.Run("[TC-PDAGENT-217] the agent's reasons are the contract's list", func(t *testing.T) {
		data, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "protocol", "src", "index.ts"))
		if err != nil {
			t.Skip("the contract source is not beside this module")
		}
		source := string(data)
		start := strings.Index(source, "export const SESSION_CHECK_REASONS = [")
		end := strings.Index(source[start:], "] as const;")
		if start < 0 || end < 0 {
			t.Fatal("SESSION_CHECK_REASONS not found")
		}
		var listed []string
		for _, part := range strings.Split(source[start:start+end], "'")[1:] {
			if part != "" && !strings.ContainsAny(part, ",\n\t ") {
				listed = append(listed, part)
			}
		}
		if strings.Join(listed, ",") != strings.Join(allReasons, ",") {
			t.Fatalf("contract %v\nagent    %v", listed, allReasons)
		}
	})
}

// runGit runs git in dir for a fixture.
func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	command := exec.Command("git", append([]string{"-C", dir}, args...)...)
	// A pre-push hook's GIT_DIR and friends would point the fixture at the
	// repository being pushed: drop every GIT_ variable it inherits.
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "GIT_") {
			command.Env = append(command.Env, entry)
		}
	}
	command.Env = append(command.Env, "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, output)
	}
	return string(output)
}

// gitRepo is a repository on branch with one commit on main and one on branch.
func gitRepo(t *testing.T, branch string) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	dir := t.TempDir()
	runGit(t, dir, "init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", "a.txt")
	runGit(t, dir, "commit", "-q", "-m", "a")
	runGit(t, dir, "checkout", "-q", "-b", branch)
	if err := os.WriteFile(filepath.Join(dir, "b.txt"), []byte("b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", "b.txt")
	runGit(t, dir, "commit", "-q", "-m", "b")
	return dir
}

func gitRule(id, test string) protocol.SessionCheckRule {
	return protocol.SessionCheckRule{ID: id, Kind: "git", Test: str(test)}
}

func TestGitRules(t *testing.T) {
	repo := gitRepo(t, "fix/issue-58")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	measure := func(dir string, rule protocol.SessionCheckRule) protocol.SessionCheckVerdict {
		return Evaluate(ctx, Session{Git: NewGit(dir)}, "", []protocol.SessionCheckRule{rule})[0]
	}

	t.Run("[TC-PDAGENT-215] branch, clean and ahead are measured in the folder", func(t *testing.T) {
		branch := gitRule("b", "branch")
		branch.Pattern = str(`^fix/`)
		expect(t, measure(repo, branch), true, ReasonBranchMatches, -1)
		branch.Pattern = str(`^feat/`)
		expect(t, measure(repo, branch), false, ReasonBranchDiffers, -1)

		expect(t, measure(repo, gitRule("c", "clean")), true, ReasonClean, 0)
		if err := os.WriteFile(filepath.Join(repo, "new.txt"), []byte("n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(repo, "a.txt"), []byte("changed"), 0o600); err != nil {
			t.Fatal(err)
		}
		expect(t, measure(repo, gitRule("c", "clean")), false, ReasonDirty, 2)
		runGit(t, repo, "checkout", "-q", "--", "a.txt")
		os.Remove(filepath.Join(repo, "new.txt"))

		ahead := gitRule("a", "ahead")
		ahead.Base, ahead.Min = str("main"), num(1)
		expect(t, measure(repo, ahead), true, ReasonAheadInRange, 1)
		ahead.Min, ahead.Max = num(2), nil
		expect(t, measure(repo, ahead), false, ReasonAheadOutOfRange, 1)
		ahead.Base = str("nowhere")
		expect(t, measure(repo, ahead), false, ReasonBaseUnknown, -1)
		ahead.Base = str("main..HEAD")
		expect(t, measure(repo, ahead), false, ReasonRuleInvalid, -1)
	})

	t.Run("[TC-PDAGENT-215] a detached head and a folder outside a repository say so", func(t *testing.T) {
		detached := gitRepo(t, "x")
		runGit(t, detached, "checkout", "-q", "--detach")
		branch := gitRule("b", "branch")
		branch.Pattern = str(`.`)
		expect(t, measure(detached, branch), false, ReasonDetached, -1)
		expect(t, measure(t.TempDir(), gitRule("c", "clean")), false, ReasonNotARepository, -1)
		expect(t, Evaluate(ctx, Session{}, "", []protocol.SessionCheckRule{gitRule("c", "clean")})[0], false, ReasonNoFolder, -1)
	})

	t.Run("[TC-PDAGENT-215] a remote branch is asked of a remote the repository names", func(t *testing.T) {
		bare := t.TempDir()
		runGit(t, bare, "init", "-q", "--bare")
		runGit(t, repo, "remote", "add", "origin", bare)
		remote := gitRule("r", "remoteBranch")
		remote.Remote, remote.Branch, remote.Exists = str("origin"), str("fix/issue-58"), new(bool)
		expect(t, measure(repo, remote), true, ReasonRemoteBranchAbsent, -1)
		runGit(t, repo, "push", "-q", "origin", "fix/issue-58")
		expect(t, measure(repo, remote), false, ReasonRemoteBranchPresent, -1)
		remote.Exists = yes()
		expect(t, measure(repo, remote), true, ReasonRemoteBranchPresent, -1)
		remote.Remote = str("upstream")
		expect(t, measure(repo, remote), false, ReasonRemoteUnreachable, -1)
		// A name the repository does not configure is not read as a path, even
		// where a repository of that name sits in the folder.
		runGit(t, repo, "clone", "-q", "--bare", bare, "local")
		remote.Remote = str("local")
		expect(t, measure(repo, remote), false, ReasonRemoteUnreachable, -1)
	})
}
