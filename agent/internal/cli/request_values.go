package cli

import (
	"fmt"
	"regexp"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// What `note`, `claim` and `lease can` check in a value before they ask the agent.
//
// The agent checks the whole frame against the contract, but the validator's answer lists
// every branch of the frame union and never says which option was wrong. So a value the
// contract cannot carry is refused here, in one line that names the option.
//
// ⚠ THE BOUNDS ARE THE CONTRACT'S (`localNoteSendSchema` and its neighbours in
// @pdmux/protocol), WRITTEN A SECOND TIME. Tighter here, and a value that works is refused;
// request_values_test.go compares both verdicts at every bound. Lengths are code points, as
// zod and the JSON schema count them. What the server decides (a stage's name, a note's 1000
// characters after cleaning) stays the server's.
const (
	noteIDsMax        = 20
	noteTextMax       = 2000
	noteNameMax       = 255
	claimRepoMax      = 200
	claimNameMax      = 200
	claimStageMax     = 32
	claimPathMax      = 300
	claimPathsMax     = 50
	claimTTLMinSecond = 60
	claimTTLMaxSecond = 604_800
)

var (
	tmuxIDShape = regexp.MustCompile(`^\$[0-9]{1,16}$`)
	// Any version and either case, as the contract reads a guid.
	uuidShape = regexp.MustCompile(`^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$`)
	// LEASE_GRANT_PATTERN in @pdmux/protocol.
	grantShape = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
)

func longerThan(text string, limit int) bool { return utf8.RuneCountInString(text) > limit }

// refuseValue ends a command on a value it cannot send: one line, without the usage text.
// ⚠ The line never repeats the value: it can hold line breaks and escape sequences.
func refuseValue(deps Deps, command, problem string) int {
	fmt.Fprintf(deps.Stderr, "pdmux-agent %s: %s\n", command, problem)
	return claimExitUsage
}

// noteTargetProblem says why --to, --host or --claim cannot name what it should, or "".
// An empty value is an option that was not given.
func noteTargetProblem(to, host, claim string) string {
	switch {
	case to != "" && !tmuxIDShape.MatchString(to) && !uuidShape.MatchString(to):
		return "--to takes <name>@<host>, a tmux id ($3) or a native session id (a UUID)"
	case host != "" && !uuidShape.MatchString(host):
		return "--host takes a host id (a UUID); with names, write --to <name>@<host>"
	case claim != "" && !uuidShape.MatchString(claim):
		return "--claim takes a claim id (a UUID)"
	}
	return ""
}

// noteNameProblem says why a session's name and its host's cannot be asked about, or "".
func noteNameProblem(asked protocol.LocalNoteTargets) string {
	if longerThan(*asked.Name, noteNameMax) || longerThan(*asked.HostLabel, noteNameMax) {
		return fmt.Sprintf("--to <name>@<host> takes names of at most %d characters each", noteNameMax)
	}
	return ""
}

// noteIDsProblem says why ids cannot be the notes of one ack, or "".
func noteIDsProblem(action string, ids []string) string {
	if len(ids) > noteIDsMax {
		return fmt.Sprintf("%s takes at most %d ids at once", action, noteIDsMax)
	}
	for i, id := range ids {
		if !uuidShape.MatchString(id) {
			return fmt.Sprintf("id %d of %d is not a note id (a UUID)", i+1, len(ids))
		}
	}
	return ""
}

// noteTextProblem refuses only what no request can carry, and names the limit the server
// applies: a text between the two can still fit once the server has cleaned it.
func noteTextProblem(text string) string {
	if longerThan(text, noteTextMax) {
		return "the text is too long: a note is at most 1000 characters and 20 lines"
	}
	return ""
}

// claimProblem says why a claim's values cannot be sent, or "". A ttl of 0 and an empty
// issue or branch are options that were not given.
func claimProblem(repo, stage, issue, branch string, ttl int, paths []string) string {
	switch {
	case longerThan(repo, claimRepoMax):
		return fmt.Sprintf("--repo takes at most %d characters", claimRepoMax)
	case longerThan(stage, claimStageMax):
		return "--stage takes plan, implement, review or merge"
	case longerThan(issue, claimNameMax):
		return fmt.Sprintf("--issue takes at most %d characters", claimNameMax)
	case longerThan(branch, claimNameMax):
		return fmt.Sprintf("--branch takes at most %d characters", claimNameMax)
	case ttl != 0 && (ttl < claimTTLMinSecond || ttl > claimTTLMaxSecond):
		return fmt.Sprintf("--ttl takes %d to %d seconds", claimTTLMinSecond, claimTTLMaxSecond)
	case len(paths) > claimPathsMax:
		return fmt.Sprintf("--path can be given at most %d times", claimPathsMax)
	}
	for _, path := range paths {
		if path == "" || longerThan(path, claimPathMax) {
			return fmt.Sprintf("--path takes a pattern of 1 to %d characters", claimPathMax)
		}
	}
	return ""
}

// leaseGrantProblem says why a name cannot be a grant's, or "".
func leaseGrantProblem(grant string) string {
	if !grantShape.MatchString(grant) {
		return "a grant's name is 1 to 32 lowercase letters, digits and hyphens, starting with a letter (push-main)"
	}
	return ""
}
