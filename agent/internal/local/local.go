// Package local is the agent's endpoint for programs on its own host: a unix socket
// in the agent's state directory that a session's processes use to ask the server
// something as that session (`pdmux-agent claim …` today).
//
// ⚠ WHO IS ASKING IS DECIDED HERE, NOT BY THE CALLER. The socket tells the agent the
// calling process (its uid and pid, from the kernel); the agent refuses another uid,
// then walks up the caller's parents to the session that runs it. A caller outside
// every session is refused, and a caller that names a session is refused unless it is
// the one found. Processes of one user are not a security boundary — any of them can
// write to a session's terminal — so this stops a session from acting as another BY
// MISTAKE; it is not a defence against the account itself.
//
// ⚠ A GRANTED CONVERSATION CAN HOLD PRIVATE TEXT. The command never reads the agent's token or config; the
// agent forwards a question over the connection it already holds, and the server answers
// as the session on the host that connection belongs to.
//
// One JSON request and one JSON response per connection, both bounded in size and time.
// Where the platform cannot name the peer, there is no listener at all.
package local

import (
	"errors"
	"path/filepath"
	"regexp"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

// SocketName is the socket's name in the agent's state directory.
const SocketName = "agent.sock"

// Bounds of one exchange. A request is a few patterns; an answer lists overlaps.
const (
	// Allow JSON escaping of every UTF-16 unit of a conversation plus the envelope.
	MaxRequestBytes  = 6*65536 + 4096
	MaxResponseBytes = 4 << 20
	// ReadTimeout is how long a caller has to send its request once connected.
	ReadTimeout = 2 * time.Second
	// HandleTimeout bounds the answer, the server's round trip included.
	HandleTimeout = 8 * time.Second
	// ClientTimeout is how long the command waits for the whole exchange.
	ClientTimeout = 10 * time.Second
	// Slots is how many callers are answered at once; the next one is told to retry.
	Slots = 8
	// QuickSlots is how many more are read while every slot is taken, for OpConversationReport.
	QuickSlots = 16
)

// Codes the agent answers with itself. Every other code is the server's.
const (
	CodeOK = "ok"
	// The caller runs as another user than the agent.
	CodePeerRefused = "LOCAL_PEER_REFUSED"
	// The caller is not inside any session of this agent.
	CodeNotInSession = "LOCAL_NOT_IN_SESSION"
	// The caller named a session, and it is not the one it runs in.
	CodeSessionMismatch = "LOCAL_SESSION_MISMATCH"
	// The request is not one the agent can forward.
	CodeRequestInvalid  = "LOCAL_REQUEST_INVALID"
	CodeRequestTooLarge = "LOCAL_REQUEST_TOO_LARGE"
	// The caller connected and sent nothing in time.
	CodeRequestTimeout = "LOCAL_REQUEST_TIMEOUT"
	// The agent could not answer in time.
	CodeTimeout = "LOCAL_TIMEOUT"
	// Every slot is busy.
	CodeBusy = "LOCAL_BUSY"
	// The agent has no connection to its server right now.
	CodeNotConnected = "LOCAL_NOT_CONNECTED"
	// The server never answered: it is older than local requests.
	CodeServerUnsupported = "LOCAL_SERVER_UNSUPPORTED"
)

// opPattern is the contract's LOCAL_OP_PATTERN.
var opPattern = regexp.MustCompile(`^[a-z][A-Za-z0-9]{0,31}$`)

// ValidOp reports whether op can name an operation.
func ValidOp(op string) bool { return opPattern.MatchString(op) }

// OpTyped says that the caller is about to press keys in Request.Session ("native:<id>" or
// "tmux:$<n>"), which need not be the one it runs in. The agent answers it itself.
const OpTyped = "typed"

// OpConversationReport hands a message of a conversation, with its text, to the agent, which
// answers that it has it and does the rest itself: a hook has no time to wait for the session to
// be found. The server knows no such operation. An agent from before it answers
// CodeRequestInvalid and sends nothing on.
//
// ⚠ IT IS ANSWERED WHEN THE SLOTS ARE FULL, TOO. The others wait for the server in theirs, and a
// hook that is told to try again has no time to.
const OpConversationReport = "conversationReport"

// Request is what a caller sends: an operation and its payload, under the key of
// the same name, as the server's `local` frame carries them.
type Request struct {
	Reminder     string                      `json:"reminder,omitempty"`
	Conversation *protocol.LocalConversation `json:"conversation,omitempty"`
	Op           string                      `json:"op"`
	// Session, when given, is the session the caller believes it runs in: a tmux
	// id (`$3`) or a native session id. The agent refuses the request when it
	// finds another. Absent asks the agent to decide, which it does either way.
	Session      string                      `json:"session,omitempty"`
	ClaimSet     *protocol.LocalClaimSet     `json:"claimSet,omitempty"`
	ClaimCheck   *protocol.LocalClaimCheck   `json:"claimCheck,omitempty"`
	ClaimRelease *protocol.LocalClaimRelease `json:"claimRelease,omitempty"`
	GrantCheck   *protocol.LocalGrantCheck   `json:"grantCheck,omitempty"`
	NoteList     *protocol.LocalNoteList     `json:"noteList,omitempty"`
	NoteAck      *protocol.LocalNoteAck      `json:"noteAck,omitempty"`
	NoteSend     *protocol.LocalNoteSend     `json:"noteSend,omitempty"`
	NoteTargets  *protocol.LocalNoteTargets  `json:"noteTargets,omitempty"`
	NoteSent     *protocol.LocalNoteSent     `json:"noteSent,omitempty"`
	// Inlet goes with OpInlet and OpInletAck, which the agent answers itself.
	Inlet *Inlet `json:"inlet,omitempty"`
}

// Response is the answer: Code is "ok", one of the agent's codes above, or the
// server's. Session is the session the agent found, once it found one.
type Response struct {
	Conversation *protocol.LocalConversationResult `json:"conversation,omitempty"`
	Code         string                            `json:"code"`
	Message      string                            `json:"message,omitempty"`
	Session      *protocol.LocalSession            `json:"session,omitempty"`
	ClaimSet     *protocol.LocalClaimSetResult     `json:"claimSet,omitempty"`
	ClaimCheck   *protocol.LocalClaimCheckResult   `json:"claimCheck,omitempty"`
	ClaimRelease *protocol.LocalClaimReleaseResult `json:"claimRelease,omitempty"`
	GrantCheck   *protocol.LocalGrantCheckResult   `json:"grantCheck,omitempty"`
	NoteList     *protocol.LocalNoteListResult     `json:"noteList,omitempty"`
	NoteAck      *protocol.LocalNoteAckResult      `json:"noteAck,omitempty"`
	NoteSend     *protocol.LocalNoteSendResult     `json:"noteSend,omitempty"`
	NoteTargets  *protocol.LocalNoteTargetsResult  `json:"noteTargets,omitempty"`
	NoteSent     *protocol.LocalNoteSentResult     `json:"noteSent,omitempty"`
	// HumanInputAt is when a person last typed in the session, Unix seconds, as the agent
	// last saw it. The agent's own word to a program on this host; the server sends none.
	HumanInputAt int64 `json:"humanInputAt,omitempty"`
}

// Refuse is a response with a code and a message.
func Refuse(code, message string) Response { return Response{Code: code, Message: message} }

// Peer is the calling process, as the kernel names it.
type Peer struct {
	UID int
	PID int
}

// ErrUnsupported says this platform cannot name a socket's peer, so it has no endpoint.
var ErrUnsupported = errors.New("this platform cannot name a local caller")

// SocketPath is where the agent of this environment listens: its state directory,
// resolved the way the agent resolves it (PDMUX_STATE_DIR first).
func SocketPath(env map[string]string) string {
	return filepath.Join(state.ResolveDir(state.DirInput{Env: env}), SocketName)
}
