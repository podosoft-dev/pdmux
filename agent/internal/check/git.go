package check

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/git"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// Time limits for one git call: local reads, and the one call that asks a
// remote (ls-remote), which waits on a network.
const (
	gitLocalLimit  = 5 * time.Second
	gitRemoteLimit = 15 * time.Second
)

// localConfig turns off what a repository's own settings could make a reading
// call run.
var localConfig = []string{"core.fsmonitor=false", "protocol.ext.allow=never"}

// Git measures git rules in one working folder, with read-only git
// (git.ReadOnlySubcommands) under time limits.
//
// ⚠ IT ASKS GIT, AND THE SESSION CAN WRITE THE REPOSITORY. A session that
// wants to cheat can make git say what it likes (a branch renamed back, a
// remote rewritten); these rules are measured by the agent rather than reported
// by the session, which is all they claim.
type Git struct {
	Run git.Runner
	// inside caches whether the folder is in a work tree: "" not asked yet.
	inside string
}

// NewGit measures in dir.
func NewGit(dir string) *Git { return &Git{Run: git.NewRunner(dir)} }

// Evaluate answers one git rule.
func (g *Git) Evaluate(ctx context.Context, rule protocol.SessionCheckRule) protocol.SessionCheckVerdict {
	if rule.Test == nil {
		return Verdict(rule.ID, false, ReasonRuleInvalid, nil)
	}
	if reason := g.repository(ctx); reason != "" {
		return Verdict(rule.ID, false, reason, nil)
	}
	switch *rule.Test {
	case "branch":
		return g.branch(ctx, rule)
	case "clean":
		return g.clean(ctx, rule)
	case "ahead":
		return g.ahead(ctx, rule)
	case "remoteBranch":
		return g.remoteBranch(ctx, rule)
	}
	return Verdict(rule.ID, false, ReasonRuleInvalid, nil)
}

func (g *Git) call(ctx context.Context, limit time.Duration, args []string, ok []int, config ...string) (string, int, error) {
	code := -1
	output, err := g.Run(ctx, args, git.CallOptions{TimeoutMs: remaining(ctx, limit), OK: ok, Config: append(append([]string{}, localConfig...), config...), Code: &code})
	return output, code, err
}

// failure is the reason a failed call gives: the deadline, or git itself.
func failure(ctx context.Context, err error) string {
	if expired(ctx) {
		return ReasonTimeLimit
	}
	var refused *git.WriteAttemptError
	if errors.As(err, &refused) {
		return ReasonRuleInvalid
	}
	return ReasonGitFailed
}

func (g *Git) repository(ctx context.Context) string {
	if g.inside == "" {
		output, _, err := g.call(ctx, gitLocalLimit, []string{"rev-parse", "--is-inside-work-tree"}, []int{0, 128})
		switch {
		case err != nil:
			return failure(ctx, err)
		case strings.TrimSpace(output) == "true":
			g.inside = "yes"
		default:
			g.inside = "no"
		}
	}
	if g.inside != "yes" {
		return ReasonNotARepository
	}
	return ""
}

func (g *Git) branch(ctx context.Context, rule protocol.SessionCheckRule) protocol.SessionCheckVerdict {
	if rule.Pattern == nil {
		return Verdict(rule.ID, false, ReasonRuleInvalid, nil)
	}
	pattern, err := Compile(*rule.Pattern)
	if err != nil {
		return Verdict(rule.ID, false, ReasonPatternInvalid, nil)
	}
	output, code, err := g.call(ctx, gitLocalLimit, []string{"symbolic-ref", "--quiet", "--short", "HEAD"}, []int{0, 1})
	if err != nil {
		return Verdict(rule.ID, false, failure(ctx, err), nil)
	}
	if code == 1 {
		return Verdict(rule.ID, false, ReasonDetached, nil)
	}
	if pattern.MatchString(strings.TrimSpace(output)) {
		return Verdict(rule.ID, true, ReasonBranchMatches, nil)
	}
	return Verdict(rule.ID, false, ReasonBranchDiffers, nil)
}

func (g *Git) clean(ctx context.Context, rule protocol.SessionCheckRule) protocol.SessionCheckVerdict {
	output, _, err := g.call(ctx, gitLocalLimit, []string{"status", "--porcelain=v1", "-z", "--untracked-files=normal"}, nil)
	if err != nil {
		return Verdict(rule.ID, false, failure(ctx, err), nil)
	}
	changed := statusEntries(output)
	if changed == 0 {
		return Verdict(rule.ID, true, ReasonClean, counted(0))
	}
	return Verdict(rule.ID, false, ReasonDirty, counted(changed))
}

// statusEntries counts the paths `status --porcelain=v1 -z` lists. A rename or
// a copy names its source in the field after it, which is not a second path.
func statusEntries(output string) int {
	fields := strings.Split(output, "\x00")
	count := 0
	for i := 0; i < len(fields); i++ {
		entry := fields[i]
		if len(entry) < 4 {
			continue
		}
		count++
		if entry[0] == 'R' || entry[0] == 'C' || entry[1] == 'R' || entry[1] == 'C' {
			i++
		}
	}
	return count
}

func (g *Git) ahead(ctx context.Context, rule protocol.SessionCheckRule) protocol.SessionCheckVerdict {
	if rule.Base == nil || !validRef(*rule.Base) || rule.Min == nil && rule.Max == nil {
		return Verdict(rule.ID, false, ReasonRuleInvalid, nil)
	}
	low, high := 0, protocol.SessionCheckLimitsAhead
	if rule.Min != nil {
		low = *rule.Min
	}
	if rule.Max != nil {
		high = *rule.Max
	}
	if low > high {
		return Verdict(rule.ID, false, ReasonRuleInvalid, nil)
	}
	base := *rule.Base
	_, code, err := g.call(ctx, gitLocalLimit, []string{"rev-parse", "--verify", "--quiet", base + "^{commit}"}, []int{0, 1})
	if err != nil {
		return Verdict(rule.ID, false, failure(ctx, err), nil)
	}
	if code != 0 {
		return Verdict(rule.ID, false, ReasonBaseUnknown, nil)
	}
	output, _, err := g.call(ctx, gitLocalLimit, []string{"rev-list", "--count", base + "..HEAD"}, nil)
	if err != nil {
		return Verdict(rule.ID, false, failure(ctx, err), nil)
	}
	ahead, err := strconv.Atoi(strings.TrimSpace(output))
	if err != nil {
		return Verdict(rule.ID, false, ReasonGitFailed, nil)
	}
	if ahead >= low && ahead <= high {
		return Verdict(rule.ID, true, ReasonAheadInRange, counted(ahead))
	}
	return Verdict(rule.ID, false, ReasonAheadOutOfRange, counted(ahead))
}

func (g *Git) remoteBranch(ctx context.Context, rule protocol.SessionCheckRule) protocol.SessionCheckVerdict {
	if rule.Remote == nil || rule.Branch == nil || !validRef(*rule.Branch) {
		return Verdict(rule.ID, false, ReasonRuleInvalid, nil)
	}
	remote, branch := *rule.Remote, *rule.Branch
	want := rule.Exists == nil || *rule.Exists
	// Only a remote the repository names: never a URL or a path a rule brings.
	_, code, err := g.call(ctx, gitLocalLimit, []string{"config", "--get", "remote." + remote + ".url"}, []int{0, 1})
	if err != nil {
		return Verdict(rule.ID, false, failure(ctx, err), nil)
	}
	if code != 0 {
		return Verdict(rule.ID, false, ReasonRemoteUnreachable, nil)
	}
	_, code, err = g.call(ctx, gitRemoteLimit, []string{"ls-remote", "--heads", "--exit-code", remote, "refs/heads/" + branch}, []int{0, 2}, "remote."+remote+".uploadpack=git-upload-pack")
	if err != nil {
		if expired(ctx) {
			return Verdict(rule.ID, false, ReasonTimeLimit, nil)
		}
		return Verdict(rule.ID, false, ReasonRemoteUnreachable, nil)
	}
	present := code == 0
	reason := ReasonRemoteBranchAbsent
	if present {
		reason = ReasonRemoteBranchPresent
	}
	return Verdict(rule.ID, present == want, reason, nil)
}
