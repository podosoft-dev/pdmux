package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// `pdmux-agent claim set|check|release`: a work claim from a shell, as the session
// the shell runs in (docs/CLAIMS.md).
//
// ⚠ IT NEVER READS THE AGENT'S TOKEN OR CONFIG. It asks the running agent over its
// local socket (internal/local); the agent decides which session is asking and asks
// the server over the connection it already holds. So nothing secret is in argv or in
// this process, and a session cannot claim as another by naming it.

// Exit codes of `claim`, its own: a script branches on "overlap" without parsing.
const (
	claimExitOK          = 0
	claimExitOverlap     = 1
	claimExitUsage       = 2
	claimExitUnreachable = 3
	claimExitRefused     = 4
)

const claimHelp = `Usage:
  pdmux-agent claim set     --repo <name> --stage <plan|implement|review|merge>
                            [--issue <key>] [--branch <name>] [--path <pattern>]...
                            [--ttl <seconds>] [--session <id>] [--json]
  pdmux-agent claim check   --repo <name> [--path <pattern>]... [--session <id>] [--json]
  pdmux-agent claim release --repo <name> [--session <id>] [--json]

Says what this session is working on (set), which other sessions' claims these
paths overlap (check), or ends this session's claim (release). The running agent
decides which session is asking from this process; --session only makes it refuse
when that is not the one. A claim is a signal, never a lock.

Exit codes:
  0  done, or no overlap        3  the agent or its server cannot be reached
  1  check found an overlap     4  refused (the reason's code is on stderr)
  2  bad arguments
`

// patterns is a repeatable --path.
type patterns []string

func (p *patterns) String() string     { return strings.Join(*p, ",") }
func (p *patterns) Set(v string) error { *p = append(*p, v); return nil }

// LocalAsk sends one request to the agent's local endpoint.
type LocalAsk func(ctx context.Context, path string, request local.Request) (local.Response, error)

func commandClaim(ctx context.Context, argv []string, deps Deps, ask LocalAsk) int {
	if len(argv) == 0 || (argv[0] != "set" && argv[0] != "check" && argv[0] != "release") {
		fmt.Fprint(deps.Stderr, claimHelp)
		return claimExitUsage
	}
	action := argv[0]
	flags := flag.NewFlagSet("claim "+action, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	repo := flags.String("repo", "", "")
	stage := flags.String("stage", "", "")
	issue := flags.String("issue", "", "")
	branch := flags.String("branch", "", "")
	ttl := flags.Int("ttl", 0, "")
	session := flags.String("session", "", "")
	asJSON := flags.Bool("json", false, "")
	var paths patterns
	flags.Var(&paths, "path", "")
	if err := flags.Parse(argv[1:]); err != nil || flags.NArg() > 0 {
		problem := "unexpected argument " + strings.Join(flags.Args(), " ")
		if err != nil {
			problem = err.Error()
		}
		fmt.Fprintf(deps.Stderr, "pdmux-agent claim: %s\n\n%s", problem, claimHelp)
		return claimExitUsage
	}
	usage := func(problem string) int {
		fmt.Fprintf(deps.Stderr, "pdmux-agent claim %s: %s\n\n%s", action, problem, claimHelp)
		return claimExitUsage
	}
	if strings.TrimSpace(*repo) == "" {
		return usage("--repo is required")
	}
	request := local.Request{Session: *session}
	switch action {
	case "set":
		if *stage == "" {
			return usage("--stage is required")
		}
		input := protocol.LocalClaimSet{Repo: *repo, Paths: append([]string{}, paths...), Stage: *stage}
		if *issue != "" {
			input.Issue = issue
		}
		if *branch != "" {
			input.Branch = branch
		}
		if *ttl != 0 {
			input.TTLSec = ttl
		}
		request.Op, request.ClaimSet = "claimSet", &input
	case "check":
		if *stage != "" || *issue != "" || *branch != "" || *ttl != 0 {
			return usage("check takes only --repo and --path")
		}
		request.Op, request.ClaimCheck = "claimCheck", &protocol.LocalClaimCheck{Repo: *repo, Paths: append([]string{}, paths...)}
	case "release":
		if len(paths) > 0 || *stage != "" || *issue != "" || *branch != "" || *ttl != 0 {
			return usage("release takes only --repo")
		}
		request.Op, request.ClaimRelease = "claimRelease", &protocol.LocalClaimRelease{Repo: *repo}
	}

	if problem := claimProblem(*repo, *stage, *issue, *branch, *ttl, paths); problem != "" {
		return refuseValue(deps, "claim "+action, problem)
	}

	path := localSocketPath(deps.Env)
	response, err := ask(ctx, path, request)
	if err != nil {
		fmt.Fprintf(deps.Stderr, "pdmux-agent claim: no agent answered at %s (%v). Run this inside a session of a running agent, as the agent's user.\n", unanswered(path, err), err)
		return claimExitUnreachable
	}
	cleanClaimAnswer(&response)
	code := claimExit(response)
	if *asJSON {
		raw, _ := json.MarshalIndent(response, "", "  ")
		fmt.Fprintln(deps.Stdout, string(raw))
	}
	if response.Code != local.CodeOK {
		fmt.Fprintf(deps.Stderr, "pdmux-agent claim: %s: %s\n", response.Code, response.Message)
		return code
	}
	if !*asJSON {
		printClaim(deps, action, response)
	}
	return code
}

// claimExit maps an answer to the command's exit code.
func claimExit(response local.Response) int {
	switch response.Code {
	case local.CodeOK:
		if response.ClaimCheck != nil && (len(response.ClaimCheck.Overlaps) > 0 || response.ClaimCheck.MoreOverlaps > 0) {
			return claimExitOverlap
		}
		return claimExitOK
	case local.CodeRequestInvalid, local.CodeRequestTooLarge:
		return claimExitUsage
	case local.CodeNotConnected, local.CodeBusy, local.CodeTimeout, local.CodeRequestTimeout:
		return claimExitUnreachable
	default:
		return claimExitRefused
	}
}

func printClaim(deps Deps, action string, response local.Response) {
	who := "this session"
	if response.Session != nil {
		who = "session " + local.SessionKey(*response.Session)
	}
	switch action {
	case "set":
		claim := response.ClaimSet.Claim
		verb := "updated"
		if response.ClaimSet.Created {
			verb = "claimed"
		} else if !response.ClaimSet.Changed {
			verb = "refreshed"
		}
		fmt.Fprintf(deps.Stdout, "%s %s for %s: %s, %d pattern(s), until %s\n", verb, claim.Repo, who, claim.Stage, len(claim.Paths), claim.ExpiresAt)
		printOverlaps(deps, response.ClaimSet.Overlaps, response.ClaimSet.MoreOverlaps)
	case "check":
		if len(response.ClaimCheck.Overlaps) == 0 && response.ClaimCheck.MoreOverlaps == 0 {
			fmt.Fprintln(deps.Stdout, "no overlap")
			return
		}
		printOverlaps(deps, response.ClaimCheck.Overlaps, response.ClaimCheck.MoreOverlaps)
	case "release":
		fmt.Fprintf(deps.Stdout, "released %s for %s\n", response.ClaimRelease.Claim.Repo, who)
	}
}

func printOverlaps(deps Deps, overlaps []protocol.LocalClaimOverlap, more int) {
	for _, overlap := range overlaps {
		owner := overlap.Owner
		if overlap.HostLabel != nil {
			owner += " on " + *overlap.HostLabel
		}
		what := overlap.Stage
		if overlap.Issue != nil {
			what = *overlap.Issue + ", " + what
		}
		pairs := make([]string, 0, len(overlap.Pairs))
		for _, pair := range overlap.Pairs {
			pairs = append(pairs, pair.Mine+" ~ "+pair.Theirs)
		}
		if overlap.Truncated {
			pairs = append(pairs, "…")
		}
		fmt.Fprintf(deps.Stdout, "overlaps %s (%s): %s\n", owner, what, strings.Join(pairs, "; "))
	}
	if more > 0 {
		fmt.Fprintf(deps.Stdout, "and %d more\n", more)
	}
}

// cleanClaimAnswer removes, from every text of the answer, what noteSafe removes from a
// note: a claim's names are other sessions' text, and `claim check` prints them in this
// terminal. A server of this release refuses them in a claim already; an older server
// stored them as they came, so the agent cleans what it prints whatever the server.
func cleanClaimAnswer(response *local.Response) {
	response.Message = noteSafe(response.Message, false)
	clean := func(text *string) {
		if text != nil {
			*text = noteSafe(*text, false)
		}
	}
	claim := func(claim *protocol.LocalClaim) {
		claim.Repo, claim.Stage, claim.ExpiresAt = noteSafe(claim.Repo, false), noteSafe(claim.Stage, false), noteSafe(claim.ExpiresAt, false)
		clean(claim.Issue)
		clean(claim.Branch)
		for i := range claim.Paths {
			claim.Paths[i] = noteSafe(claim.Paths[i], false)
		}
	}
	overlaps := func(list []protocol.LocalClaimOverlap) {
		for i := range list {
			overlap := &list[i]
			overlap.Stage, overlap.Owner = noteSafe(overlap.Stage, false), noteSafe(overlap.Owner, false)
			clean(overlap.Issue)
			clean(overlap.Branch)
			clean(overlap.HostLabel)
			for j := range overlap.Pairs {
				overlap.Pairs[j].Mine, overlap.Pairs[j].Theirs = noteSafe(overlap.Pairs[j].Mine, false), noteSafe(overlap.Pairs[j].Theirs, false)
			}
		}
	}
	if set := response.ClaimSet; set != nil {
		claim(&set.Claim)
		overlaps(set.Overlaps)
	}
	if check := response.ClaimCheck; check != nil {
		overlaps(check.Overlaps)
	}
	if release := response.ClaimRelease; release != nil {
		claim(&release.Claim)
	}
}
