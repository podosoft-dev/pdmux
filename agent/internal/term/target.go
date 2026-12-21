package term

import (
	"os"
	"regexp"
	"slices"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// SessionNamePattern is the class a multiplexer session name must fall in.
//
// ⚠ IT IS CHECKED HERE EVEN THOUGH THE CONTRACT ALREADY CHECKS IT. The value is
// about to become argv for `tmux`, and the frame reached us through a server
// that may have been built from a different version of the contract — terminal
// frames are also the one union the agent does not schema-validate on arrival
// (they arrive dozens per keystroke). One of the two layers is the one that
// happens to be right on the day they disagree, so both exist.
var tmuxSessionIDPattern = regexp.MustCompile(`^\$[0-9]{1,16}$`)

var SessionNamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

// DefaultSession is what an open with no session name attaches to.
const DefaultSession = "main"

// Resolved is the argv a PTY should start, plus a label for the log line.
type Resolved struct {
	File string
	Args []string
	// Label names the target for humans: `shell` or `session:<name>`. It is what
	// the log prints, so it must never grow to hold a path or a token.
	Label string
	// Session is the multiplexer session name; empty for a shell.
	Session string
}

// MissingMultiplexerMessage is what a browser is told when a `session` terminal
// cannot start because there is no multiplexer on this host.
//
// ⚠ IT REPLACES A RAW GO ERROR THAT USED TO REACH THE SCREEN. What a person saw
// was `failed to open terminal: exec: "tmux": executable file not found in $PATH`
// — accurate, and useless: it names a variable they cannot see, in a process they
// did not start, and it does not say the shell option beside it still works.
//
// ⚠ AND IT DOES NOT TELL ANYONE TO INSTALL ANYTHING. What is on a host is that
// host owner's decision; this agent reports and does not provision. So the
// sentence states the fact and the alternative, and stops there.
const MissingMultiplexerMessage = "This host has no terminal multiplexer, so a session cannot be opened. A shell terminal works, but it ends when the connection does."

// SessionNotFoundMessage is the refusal of a passive open whose session has ended: the
// same code the native helper gives, which the browser already turns into a sentence.
const SessionNotFoundMessage = "SESSION_NOT_FOUND"

// TmuxSilentMessage is the refusal of a passive open when tmux gave no answer: the session may
// be there, so it is not the one above, on which a browser offers a new session.
const TmuxSilentMessage = "The terminal multiplexer on this host did not answer, so the session was not opened. It may still be running; open it again."

// InvalidTargetError is a target the agent refuses to start.
type InvalidTargetError struct {
	// Name is the offending session name, already truncated: it is echoed to the
	// browser in an error frame, and an unbounded string from the wire is not
	// something to hand back out.
	Name string
}

func (e *InvalidTargetError) Error() string {
	return "invalid session name: " + e.Name
}

// muxBinary is the multiplexer this agent knows how to drive. Named once so the
// collector, the doctor and the PTY cannot drift apart on it.
const muxBinary = "tmux"

// MultiplexerAvailable reports whether a `session` terminal can start at all.
//
// which is injected by specs; nil uses the real lookup, which searches PATH and
// then the places a person's own install lands — see sys.ResolveBinary. It has to
// be the same lookup the PTY will use, or this answers about a different tmux
// than the one that is about to be executed.
func MultiplexerAvailable(which func(string) (string, bool)) bool {
	if which == nil {
		which = sys.Which
	}
	_, found := which(muxBinary)
	return found
}

// ResolveTarget decides what a terminal actually attaches to.
//
//	session -> tmux new -A -s <name>   attach if it exists, create if not, so the
//	                                   work survives a dropped socket
//	shell   -> $SHELL -l               dies with the connection (the UI warns)
//
// That difference is why `session` is the default kind, and it matters more now
// than it did: a remote update restarts the agent, so every shell pane dies with
// it while every session pane re-attaches to work that kept running.
//
// getenv is injected by specs; nil reads the process environment.
func ResolveTarget(target protocol.TerminalTarget, getenv func(string) string) (Resolved, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	if target.Kind == protocol.TerminalShell {
		return resolveShell(getenv), nil
	}
	if target.TmuxID != nil {
		id := *target.TmuxID
		if !tmuxSessionIDPattern.MatchString(id) {
			return Resolved{}, &InvalidTargetError{Name: truncate(id, 64)}
		}
		return Resolved{File: sys.ResolveBinary(muxBinary, ""), Args: []string{"attach-session", "-t", id}, Label: "session:" + id, Session: id}, nil
	}
	// Absent means `main`; present-but-empty is a name that fails the pattern, and
	// is refused rather than quietly turned into the default. The distinction is
	// the reason Session is a pointer in the contract.
	name := DefaultSession
	if target.Session != nil {
		name = *target.Session
	}
	if !SessionNamePattern.MatchString(name) {
		return Resolved{}, &InvalidTargetError{Name: truncate(name, 64)}
	}
	if passiveTarget(target) {
		// A passive pane (a view of the session) joins the session that is there and never
		// starts one: its name came from the host's last report, and the session may have
		// ended since. `=` matches the name exactly, as the Manager's lookup does.
		return Resolved{File: sys.ResolveBinary(muxBinary, ""), Args: []string{"attach-session", "-t", "=" + name}, Label: "session:" + name, Session: name}, nil
	}
	// `new -A` = attach if the session exists, create otherwise — one command for
	// both intents, so the browser never has to ask which case it is in. How the
	// window is sized is added by the Manager (WithWindowPolicy).
	return Resolved{
		// Same resolution the session collector uses: PATH first, then where a
		// person's own install would be. A service manager's PATH has neither.
		File:    sys.ResolveBinary(muxBinary, ""),
		Args:    []string{"new", "-A", "-s", name},
		Label:   "session:" + name,
		Session: name,
	}, nil
}

// WithWindowPolicy adds to a session attach what sizes its window.
//
// With size owners (tmux 2.9 and later) the agent sizes the window itself
// (tmux_owner.go): it pins an existing session's windows before the client
// attaches, so nothing is added; a window this attach creates is pinned at the
// creating client's size (`resize-window -A` with one client) and marked as
// inheriting, so its policy is restored after the last pdmux viewer leaves.
//
// Without (legacy), the window follows its largest client, as before size
// owners: a compact dashboard cannot shrink a full-size viewer. On tmux before
// 2.9 that line fails and tmux skips the marker with it.
//
// Either way only this session's windows are touched, never the user's global
// defaults. -o marks a created window without replacing a value the Manager
// saved, and -q keeps that silent.
func WithWindowPolicy(resolved Resolved, legacy bool) Resolved {
	if resolved.Session == "" {
		return resolved
	}
	byID := strings.HasPrefix(resolved.Session, "$")
	window := tmuxSessionTarget(resolved.Session) + ":"
	mark := []string{";", "set-option", "-w", "-o", "-q", "-t", window, windowSizeMarker, inheritedWindowSize}
	args := slices.Clone(resolved.Args)
	switch {
	case legacy && byID:
		args = append(args, ";", "set-window-option", "-t", window, "window-size", "largest")
	case legacy:
		args = append(append(args, ";", "set-window-option", "-t", window, "window-size", "largest"), mark...)
	case !byID:
		args = append(append(args, mark...), ";", "resize-window", "-A", "-t", window)
	}
	resolved.Args = args
	return resolved
}
