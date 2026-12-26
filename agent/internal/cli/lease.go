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

// `pdmux-agent lease can <grant>`: does the lease a workflow run holds on this
// session carry the grant a person's approval attached? (docs/WORKFLOWS.md)
//
// ⚠ PDMUX ENFORCES NOTHING ON THE HOST WITH THIS. It answers a question; a site's
// own hook (a CLI's pre-tool hook, a git hook) decides what to refuse on the answer.
//
// ⚠ ASKED EVERY TIME, KEPT NOWHERE. The agent asks the server over its connection
// for each call and this process prints the answer; no positive answer is cached on
// the host, so a grant that ended (release, run end, expiry) answers "not held" on
// the very next call. As with `claim`, it never reads the agent's token or config,
// and the session asking is the one the agent finds from this process.

// Exit codes of `lease can`, its own: a hook branches on 0 without parsing.
const (
	leaseExitHeld        = 0
	leaseExitNotHeld     = 1
	leaseExitUnreachable = 3
	leaseExitError       = 4
)

const leaseHelp = `Usage:
  pdmux-agent lease can <grant> [--session <id>] [--json]

Asks whether the lease a workflow run holds on this session carries <grant>, a
permission a person attached by choosing an approval's answer on the run's page.
A grant's name is 1 to 32 lowercase letters, digits and hyphens, starting with a
letter (push-main); any other name is refused without asking.
The running agent decides which session is asking from this process and asks its
server every time; --session only makes it refuse when that is not the one.
pdmux enforces nothing on this host: a hook of your own decides on the answer.

Exit codes:
  0  held                        3  the agent or its server cannot be reached
  1  not held                    4  any other error (the code is on stderr),
                                    bad arguments included
`

func commandLease(ctx context.Context, argv []string, deps Deps, ask LocalAsk) int {
	if len(argv) == 0 || argv[0] != "can" {
		fmt.Fprint(deps.Stderr, leaseHelp)
		return leaseExitError
	}
	flags := flag.NewFlagSet("lease can", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	session := flags.String("session", "", "")
	asJSON := flags.Bool("json", false, "")
	// The grant may come before or after the flags.
	var names []string
	rest := argv[1:]
	for {
		if err := flags.Parse(rest); err != nil {
			fmt.Fprintf(deps.Stderr, "pdmux-agent lease can: %s\n\n%s", err.Error(), leaseHelp)
			return leaseExitError
		}
		if flags.NArg() == 0 {
			break
		}
		names = append(names, flags.Arg(0))
		rest = flags.Args()[1:]
	}
	if len(names) != 1 {
		fmt.Fprintf(deps.Stderr, "pdmux-agent lease can: name exactly one grant\n\n%s", leaseHelp)
		return leaseExitError
	}
	grant := names[0]
	if problem := leaseGrantProblem(grant); problem != "" {
		// ⚠ Not refuseValue's own code: a hook reads this command's codes, where 4 is the error.
		refuseValue(deps, "lease can", problem)
		return leaseExitError
	}
	request := local.Request{Op: "grantCheck", Session: *session, GrantCheck: &protocol.LocalGrantCheck{Grant: grant}}

	path := localSocketPath(deps.Env)
	response, err := ask(ctx, path, request)
	if err != nil {
		fmt.Fprintf(deps.Stderr, "pdmux-agent lease: no agent answered at %s (%v). Run this inside a session of a running agent, as the agent's user.\n", unanswered(path, err), err)
		return leaseExitUnreachable
	}
	code := leaseExit(response)
	if *asJSON {
		raw, _ := json.MarshalIndent(response, "", "  ")
		fmt.Fprintln(deps.Stdout, string(raw))
	}
	if response.Code != local.CodeOK || response.GrantCheck == nil {
		message := response.Message
		if response.Code == local.CodeOK {
			message = "the agent's answer carried no result"
		}
		fmt.Fprintf(deps.Stderr, "pdmux-agent lease: %s: %s\n", response.Code, message)
		return code
	}
	if !*asJSON {
		who := "this session"
		if response.Session != nil {
			who = "session " + local.SessionKey(*response.Session)
		}
		if response.GrantCheck.Held {
			fmt.Fprintf(deps.Stdout, "held: %s on %s\n", grant, who)
		} else {
			line := fmt.Sprintf("not held: %s on %s", grant, who)
			if message := strings.TrimSpace(response.Message); message != "" {
				line += ": " + message
			}
			fmt.Fprintln(deps.Stdout, line)
		}
	}
	return code
}

// leaseExit maps an answer to the command's exit code. Only an "ok" that says held
// is 0: anything the command does not understand denies.
func leaseExit(response local.Response) int {
	switch response.Code {
	case local.CodeOK:
		if response.GrantCheck == nil {
			return leaseExitError
		}
		if response.GrantCheck.Held {
			return leaseExitHeld
		}
		return leaseExitNotHeld
	case local.CodeNotConnected, local.CodeBusy, local.CodeTimeout, local.CodeRequestTimeout:
		return leaseExitUnreachable
	default:
		return leaseExitError
	}
}
