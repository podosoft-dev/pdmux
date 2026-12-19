package collect

// Multiplexer sessions on the host.
//
// WHY A MISSING TMUX IS NOT AN ERROR: most hosts that join a fleet have no
// multiplexer at all, and an agent that logs a failure every few seconds for a
// tool nobody installed trains its operator to ignore the log. No tmux means an
// empty list, which is the truth — plus one `mux.missing` diagnostic on the card
// (diagnostics.go), which is where that fact belongs.
//
// Ported from apps/agent/src/collect/sessions.ts.

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// SessionFormat is the tmux format string the parser below expects.
//
// session_alerts lists the windows with an alert flag ("0!,2#"): `!` is a bell.
// It is how a bell in a tmux session can be seen without a control-mode client
// and without changing any option on the server: tmux flags a window that rang
// unless an attached client is looking at it, and clears the flag when one
// does. A tmux older than the variable prints nothing for it.
//
// The last field names the server, not the session: its pid and when it started.
// tmux numbers sessions from `$0` on every server, so `$0` before a restart and
// `$0` after it are two sessions, and this is how the agent tells them apart
// (TmuxServer below). session_created tells a server of pdmux the same of one
// session (MuxSession.CreatedAt).
const SessionFormat = "#{session_name}|#{session_attached}|#{session_windows}|#{session_id}|#{session_alerts}|#{session_created}|#{pid}:#{start_time}"

// sessionFields is how many fields SessionFormat has.
var sessionFields = strings.Count(SessionFormat, "|") + 1

// sessionParts splits one line of SessionFormat. Only the name can hold the
// separator, so a field too many is the name's; a variable this tmux does not know
// prints nothing between its separators and moves no field.
func sessionParts(line string) []string {
	parts := strings.Split(line, "|")
	if extra := len(parts) - sessionFields; extra > 0 {
		parts = append([]string{strings.Join(parts[:extra+1], "|")}, parts[extra+1:]...)
	}
	return parts
}

// sessionCreated reads session_created, nil for anything that is not a time.
func sessionCreated(value string) *int64 {
	at, err := strconv.ParseInt(value, 10, 64)
	if err != nil || at <= 0 || at > math.MaxUint32 {
		return nil
	}
	return &at
}

var tmuxAlertsPattern = regexp.MustCompile(`^[0-9!#~,]*$`)

// defaultSessionTimeoutMs bounds the tmux call. A wedged server must cost this
// pass its session list and nothing else.
const defaultSessionTimeoutMs = 4_000

// sessionNameMax is muxSession.name's maxLength in the contract. Truncating here
// means an absurd session name costs its own tail rather than the whole frame.
const sessionNameMax = 128

var tmuxIDPattern = regexp.MustCompile(`^\$[0-9]{1,16}$`)

// SessionReading is the session list plus the one extra fact the same command
// already proves.
type SessionReading struct {
	Sessions []protocol.MuxSession
	// Present is whether a multiplexer is installed at all. The heartbeat already
	// runs this command every beat, so reporting `mux.missing` costs nothing
	// extra — which is the whole reason this reading is separate from the list.
	Present bool
	// Bells names, by tmux id, the windows of each session whose bell flag is
	// set. Only tmux sessions with a valid id and a ringing window appear.
	Bells map[string][]string
	// TmuxServer names the tmux server that listed the sessions, as its pid and
	// start time (`4242:1797218304`). Empty when no server answered or it did
	// not say.
	TmuxServer string
	// TmuxUnknown says tmux did not answer, for a reason other than "there is no
	// server": the list timed out (a host stalled in swap), the socket refused
	// this user, the server broke off. The sessions are not known, which is not
	// the same as none: the agent keeps reporting the last list it read
	// (agent/tmux_server.go). TmuxError says why.
	TmuxUnknown bool
	TmuxError   string
	// NativeListed says whether Sessions holds every native session there is, none
	// included: false when an engine that may hold some did not answer, nil when none did.
	NativeListed *bool
}

// parseSessions reads `name|attached|windows` per line; unparsable counts fall
// back to 0.
func parseSessions(text string) []protocol.MuxSession {
	out := []protocol.MuxSession{}
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		parts := sessionParts(line)
		name := truncateRunes(parts[0], sessionNameMax)
		// The contract requires a non-empty name; a nameless row would fail the
		// whole heartbeat, so it is dropped instead.
		if name == "" {
			continue
		}
		session := protocol.NewMuxSession()
		session.Name = name
		if id := partAt(parts, 3); tmuxIDPattern.MatchString(id) {
			session.TmuxID = &id
			session.CreatedAt = sessionCreated(partAt(parts, 5))
		}
		session.Attached = toCount(partAt(parts, 1))
		session.Windows = toCount(partAt(parts, 2))
		out = append(out, session)
	}
	return out
}

func partAt(parts []string, index int) string {
	if index >= len(parts) {
		return ""
	}
	return parts[index]
}

// toCount mirrors the TypeScript's Number()+floor: anything that is not a
// non-negative number is 0, because a count is the one field here where 0 is the
// truthful answer for "tmux told us nothing".
func toCount(value string) int {
	parsed, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	// "NaN" and "Inf" PARSE in Go, and converting either to int is undefined
	// behaviour — so they are rejected explicitly rather than assumed away.
	if err != nil || math.IsNaN(parsed) || math.IsInf(parsed, 0) || parsed < 0 {
		return 0
	}
	if parsed > math.MaxInt32 {
		return math.MaxInt32
	}
	return int(parsed)
}

// resolveMux names the binary to run.
//
// Resolved rather than named: a multiplexer installed per-user or by a package
// manager is invisible to a service manager's PATH, and reporting `mux.missing`
// for a tmux that IS installed is the wrong answer twice over — the card gets a
// badge it should not have, and every `session` terminal is refused.
//
// ⚠ A VARIABLE BECAUSE THE NEGATIVE CASE CANNOT BE STAGED OTHERWISE. Two of the
// searched directories are absolute system prefixes, so a spec that clears PATH
// still finds the multiplexer the machine running the spec happens to have. This
// file's "no multiplexer" case did exactly that once — it passed by finding the
// real one — so the seam exists to let a spec state absence and mean it.
var resolveMux = func() string { return sys.ResolveBinary("tmux", "") }

// ReadSessions lists sessions and reports whether a multiplexer exists.
func ReadSessions(ctx context.Context, timeoutMs int) SessionReading {
	result := sys.Run(ctx, resolveMux(), sys.TmuxUTF8("list-sessions", "-F", SessionFormat),
		sys.Options{TimeoutMs: boundMs(timeoutMs, defaultSessionTimeoutMs)})
	if result.NotFound {
		return SessionReading{Sessions: []protocol.MuxSession{}, Present: false}
	}
	// Exit 1 with "no server running" is the ordinary state of a fresh host —
	// tmux IS installed, there is simply nothing running under it.
	if result.Code != 0 && noTmuxServer(result) {
		return SessionReading{Sessions: []protocol.MuxSession{}, Present: true}
	}
	// ⚠ ANY OTHER FAILURE IS NOT AN EMPTY LIST. The server ends what a person
	// allowed for a tmux session at the first heartbeat without it, so reading a
	// timed-out list as "no sessions" ended every permission and lease on a host
	// that stalled for four seconds.
	if result.Code != 0 {
		reason := "tmux timed out"
		if !result.TimedOut {
			first, _, _ := strings.Cut(strings.TrimSpace(result.Stderr), "\n")
			reason = truncateRunes(fmt.Sprintf("tmux exited %d: %s", result.Code, first), 200)
		}
		return SessionReading{Sessions: []protocol.MuxSession{}, Present: true, TmuxUnknown: true, TmuxError: reason}
	}
	return SessionReading{Sessions: parseSessions(result.Stdout), Present: true, Bells: parseBells(result.Stdout), TmuxServer: parseServer(result.Stdout)}
}

// noTmuxServer is whether a failed list is tmux saying there is no server: a
// socket nobody listens on, or none at all. tmux 3.4 words them so, in English
// whatever the locale (it sets no LC_MESSAGES).
func noTmuxServer(result sys.Result) bool {
	if result.TimedOut || result.Code != 1 {
		return false
	}
	message := strings.TrimSpace(result.Stderr)
	return strings.HasPrefix(message, "no server running on ") ||
		strings.HasPrefix(message, "error connecting to ") && strings.HasSuffix(message, "(No such file or directory)")
}

var tmuxServerPattern = regexp.MustCompile(`^[0-9]{1,10}:[0-9]{1,20}$`)

// parseServer reads the server field off the first line that has a valid one:
// every line of one listing names the same server. The field is the line's
// last, which a `|` in a session name cannot move.
func parseServer(text string) string {
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(raw)
		if server := line[strings.LastIndex(line, "|")+1:]; strings.Contains(line, "|") && tmuxServerPattern.MatchString(server) {
			return server
		}
	}
	return ""
}

// parseBells reads the bell flags out of the same lines parseSessions reads:
// for each session with a valid tmux id, the windows whose alerts include `!`.
func parseBells(text string) map[string][]string {
	bells := map[string][]string{}
	for _, raw := range strings.Split(text, "\n") {
		parts := sessionParts(strings.TrimSpace(raw))
		id, alerts := partAt(parts, 3), partAt(parts, 4)
		if !tmuxIDPattern.MatchString(id) || len(alerts) > 4096 || !tmuxAlertsPattern.MatchString(alerts) {
			continue
		}
		for _, window := range strings.Split(alerts, ",") {
			// tmux writes the index, then `#` (activity), `!` (bell), `~` (silence).
			if strings.Contains(window, "!") {
				bells[id] = append(bells[id], strings.TrimRight(window, "#!~"))
			}
		}
	}
	return bells
}

// Sessions is ReadSessions for callers that only want the list.
func Sessions(ctx context.Context, timeoutMs int) []protocol.MuxSession {
	return ReadSessions(ctx, timeoutMs).Sessions
}

// truncateRunes clips to a rune count, never a byte count: half a rune is
// invalid UTF-8, and the contract's maxLength counts characters.
func truncateRunes(value string, max int) string {
	runes := []rune(value)
	if len(runes) <= max {
		return value
	}
	return string(runes[:max])
}
