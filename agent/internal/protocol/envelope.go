package protocol

// The four discriminated unions, and the only place that knows how to turn
// bytes into one of their branches.
//
// ⚠ THE DISCRIMINATOR IS NOT IN THE SCHEMA. In zod these are
// `z.discriminatedUnion('type', …)`, and that name survives generation only as
// `properties.type.const` on every branch — a JSON-Schema validator will happily
// tell you "none of the 6 branches matched" and never mention which key decides.
// So the reader does it explicitly: read `type`, decode THAT branch, and fail
// with the offending value when it names no branch.
//
// AN UNKNOWN TYPE IS AN ERROR, WHILE AN UNKNOWN FIELD IS IGNORED. That asymmetry
// is deliberate: a newer peer adding a field must keep working against this
// build (encoding/json drops it, matching zod's `strip`), but a frame this build
// cannot act on must not be half-executed. The caller logs it and keeps the
// connection — the one thing you must always be able to say to a broken agent is
// "update yourself".
//
// A NOTE ON THE `stampXxx` METHODS: each branch's union method STAMPS its own
// discriminator and returns it. Encoding calls it, so a frame built as a plain
// struct literal cannot go out with `"type":""`. The method is unexported, which
// also closes the union — only this package can add a branch, exactly like zod's
// closed list.

import (
	"encoding/json"
	"fmt"
)

// ---------------------------------------------------------------------------
// Discriminator values
// ---------------------------------------------------------------------------

// UpstreamType discriminates agent -> server frames.
type UpstreamType string

const (
	UpstreamHello              UpstreamType = "hello"
	UpstreamHeartbeat          UpstreamType = "heartbeat"
	UpstreamRepos              UpstreamType = "repos"
	UpstreamTerminal           UpstreamType = "terminal"
	UpstreamPong               UpstreamType = "pong"
	UpstreamUpdateStatus       UpstreamType = "updateStatus"
	UpstreamExecResult         UpstreamType = "execResult"
	UpstreamExecOutput         UpstreamType = "execOutput"
	UpstreamJobState           UpstreamType = "jobState"
	UpstreamCredentialState    UpstreamType = "credentialState"
	UpstreamAiCliState         UpstreamType = "aiCliState"
	UpstreamDispatchResult     UpstreamType = "dispatchResult"
	UpstreamSessionCheckResult UpstreamType = "sessionCheckResult"
	UpstreamFsDir              UpstreamType = "fsDir"
	UpstreamFsFile             UpstreamType = "fsFile"
	UpstreamFsChunk            UpstreamType = "fsChunk"
	UpstreamFsWrote            UpstreamType = "fsWrote"
	UpstreamFsRemoved          UpstreamType = "fsRemoved"
	UpstreamFsResolved         UpstreamType = "fsResolved"
	UpstreamFsTransferResult   UpstreamType = "fsTransferResult"
	UpstreamLocal              UpstreamType = "local"
)

// DownstreamType discriminates server -> agent frames.
type DownstreamType string

const (
	DownstreamWelcome      DownstreamType = "welcome"
	DownstreamConfig       DownstreamType = "config"
	DownstreamUpdate       DownstreamType = "update"
	DownstreamTerminal     DownstreamType = "terminal"
	DownstreamPing         DownstreamType = "ping"
	DownstreamCollect      DownstreamType = "collect"
	DownstreamCommitDetail DownstreamType = "commitDetail"
	DownstreamDetailAck    DownstreamType = "detailAck"
	DownstreamFileTree     DownstreamType = "fileTree"
	DownstreamFileContent  DownstreamType = "fileContent"
	DownstreamExec         DownstreamType = "exec"
	DownstreamJobStart     DownstreamType = "jobStart"
	DownstreamJobStop      DownstreamType = "jobStop"
	DownstreamJobCheck     DownstreamType = "jobCheck"
	DownstreamCredentials  DownstreamType = "credentials"
	DownstreamAiClis       DownstreamType = "aiClis"
	DownstreamDispatch     DownstreamType = "dispatch"
	DownstreamSessionCheck DownstreamType = "sessionCheck"
	DownstreamFsList       DownstreamType = "fsList"
	DownstreamFsRead       DownstreamType = "fsRead"
	DownstreamFsGet        DownstreamType = "fsGet"
	DownstreamFsPut        DownstreamType = "fsPut"
	DownstreamFsDelete     DownstreamType = "fsDelete"
	DownstreamFsResolve    DownstreamType = "fsResolve"
	DownstreamFsTransfer   DownstreamType = "fsTransfer"
	DownstreamLocalResult  DownstreamType = "localResult"
)

// TerminalServerType discriminates agent -> server -> browser terminal frames.
type TerminalServerType string

const (
	TermReady         TerminalServerType = "ready"
	TermOutput        TerminalServerType = "output"
	TermExit          TerminalServerType = "exit"
	TermError         TerminalServerType = "error"
	TermScreen        TerminalServerType = "screen"
	TermSessionResult TerminalServerType = "session-result"
	TermSize          TerminalServerType = "size"
	TermClipboard     TerminalServerType = "clipboard"
)

// TerminalClientType discriminates browser -> server -> agent terminal frames.
type TerminalClientType string

const (
	TermOpen           TerminalClientType = "open"
	TermInput          TerminalClientType = "input"
	TermResize         TerminalClientType = "resize"
	TermClose          TerminalClientType = "close"
	TermViewport       TerminalClientType = "viewport"
	TermMouse          TerminalClientType = "mouse"
	TermSessionControl TerminalClientType = "session-control"
)

// ---------------------------------------------------------------------------
// Union interfaces
// ---------------------------------------------------------------------------

// UpstreamFrame is one branch of the agent -> server union. The method is
// unexported on purpose: no package outside this one can add a branch, which is
// what makes a type switch over the branches exhaustive by construction.
type UpstreamFrame interface {
	stampUpstream() UpstreamType
}

// DownstreamFrame is one branch of the server -> agent union.
type DownstreamFrame interface {
	stampDownstream() DownstreamType
}

// TerminalServerFrame is one branch of the agent -> browser terminal union.
type TerminalServerFrame interface {
	stampTerminalServer() TerminalServerType
}

// TerminalClientFrame is one branch of the browser -> agent terminal union.
type TerminalClientFrame interface {
	stampTerminalClient() TerminalClientType
}

// ---------------------------------------------------------------------------
// Agent -> server branches
// ---------------------------------------------------------------------------

// HelloFrame introduces the agent. It is sent the instant the socket opens.
type HelloFrame struct {
	Type  UpstreamType `json:"type"`
	Hello AgentHello   `json:"hello"`
}

type FsTransferFrame struct {
	Type     DownstreamType    `json:"type"`
	Transfer FsTransferRequest `json:"transfer"`
}

type FsTransferResultFrame struct {
	Type   UpstreamType     `json:"type"`
	Result FsTransferResult `json:"result"`
}

// LocalFrame carries one question from a session on this host (AgentLocalRequest).
type LocalFrame struct {
	Type  UpstreamType      `json:"type"`
	Local AgentLocalRequest `json:"local"`
}

// LocalResultFrame carries the server's answer to one LocalFrame.
type LocalResultFrame struct {
	Type   DownstreamType   `json:"type"`
	Result AgentLocalResult `json:"result"`
}

func (f *LocalFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamLocal
	return f.Type
}

func (f *LocalResultFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamLocalResult
	return f.Type
}

func (f *FsTransferFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamFsTransfer
	return f.Type
}

func (f *FsTransferResultFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamFsTransferResult
	return f.Type
}

// HeartbeatFrame carries every value a host card draws, in one pass.
type HeartbeatFrame struct {
	Type      UpstreamType `json:"type"`
	Heartbeat Heartbeat    `json:"heartbeat"`
}

// ReposFrame is the read-only git snapshot for every watched checkout.
type ReposFrame struct {
	Type  UpstreamType   `json:"type"`
	Ts    int64          `json:"ts"`
	Repos []RepoSnapshot `json:"repos"`
}

// TerminalUpstream wraps one PTY frame on its way to the browser.
type TerminalUpstream struct {
	Type  UpstreamType        `json:"type"`
	Frame TerminalServerFrame `json:"frame"`
}

// PongFrame answers a PingFrame.
type PongFrame struct {
	Type UpstreamType `json:"type"`
	Ts   int64        `json:"ts"`
}

// UpdateStatusFrame reports progress and outcome of a remote update.
type UpdateStatusFrame struct {
	Type   UpstreamType `json:"type"`
	Update UpdateStatus `json:"update"`
}

// ExecResultFrame carries the outcome of one command back to the server.
type ExecResultFrame struct {
	Type   UpstreamType `json:"type"`
	Result ExecResult   `json:"result"`
}

// ExecOutputFrame carries what a running command or job printed since the last one.
type ExecOutputFrame struct {
	Type   UpstreamType `json:"type"`
	Output ExecOutput   `json:"output"`
}

// JobStateFrame says where one job is.
type JobStateFrame struct {
	Type UpstreamType  `json:"type"`
	Job  AgentJobState `json:"job"`
}

// CredentialStateFrame says what became of each credential of a CredentialsFrame. It
// is never sent before one: an older server does not know it.
type CredentialStateFrame struct {
	Type  UpstreamType         `json:"type"`
	State AgentCredentialState `json:"state"`
}

// AiCliStateFrame says how the CLIs of an AiClisFrame stand. It is never sent before
// one: an older server does not know it.
type AiCliStateFrame struct {
	Type  UpstreamType    `json:"type"`
	State AgentAiCliState `json:"state"`
}

// DispatchResultFrame carries the outcome of one dispatch back to the server.
type DispatchResultFrame struct {
	Type   UpstreamType   `json:"type"`
	Result DispatchResult `json:"result"`
}

// SessionCheckResultFrame carries one session check's verdicts back to the server.
type SessionCheckResultFrame struct {
	Type   UpstreamType       `json:"type"`
	Result SessionCheckResult `json:"result"`
}

// FsDirFrame carries one directory listing back to the server.
//
// ⚠ A FRAME OF ITS OWN, NOT A FIELD ON ReposFrame. A repository snapshot is
// addressed by a checkout path and a sha; this is neither, and folding it in
// would put a live listing inside a document whose whole design is that it is
// immutable once written.
type FsDirFrame struct {
	Type UpstreamType `json:"type"`
	Dir  FsDir        `json:"dir"`
}

// FsFileFrame carries one file's contents back to the server.
type FsFileFrame struct {
	Type UpstreamType `json:"type"`
	File FsFile       `json:"file"`
}

type FsChunkFrame struct {
	Type  UpstreamType `json:"type"`
	Chunk FsChunk      `json:"chunk"`
}

type FsWroteFrame struct {
	Type  UpstreamType `json:"type"`
	Wrote FsWrote      `json:"wrote"`
}

type FsRemovedFrame struct {
	Type    UpstreamType `json:"type"`
	Removed FsRemoved    `json:"removed"`
}

// FsResolvedFrame answers one FsResolveFrame: which printed paths are files.
type FsResolvedFrame struct {
	Type     UpstreamType `json:"type"`
	Resolved FsResolved   `json:"resolved"`
}

func (f *FsDirFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamFsDir
	return UpstreamFsDir
}

func (f *FsFileFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamFsFile
	return UpstreamFsFile
}

func (f *FsChunkFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamFsChunk
	return UpstreamFsChunk
}

func (f *FsWroteFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamFsWrote
	return UpstreamFsWrote
}

func (f *FsRemovedFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamFsRemoved
	return UpstreamFsRemoved
}

func (f *FsResolvedFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamFsResolved
	return UpstreamFsResolved
}

func (f *HelloFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamHello
	return UpstreamHello
}

func (f *HeartbeatFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamHeartbeat
	return UpstreamHeartbeat
}

func (f *ReposFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamRepos
	return UpstreamRepos
}

func (f *TerminalUpstream) stampUpstream() UpstreamType {
	f.Type = UpstreamTerminal
	return UpstreamTerminal
}

func (f *PongFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamPong
	return UpstreamPong
}

func (f *ExecResultFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamExecResult
	return UpstreamExecResult
}

func (f *ExecOutputFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamExecOutput
	return UpstreamExecOutput
}

func (f *CredentialStateFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamCredentialState
	return UpstreamCredentialState
}

func (f *AiCliStateFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamAiCliState
	return UpstreamAiCliState
}

func (f *JobStateFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamJobState
	return UpstreamJobState
}

func (f *DispatchResultFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamDispatchResult
	return UpstreamDispatchResult
}

func (f *SessionCheckResultFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamSessionCheckResult
	return UpstreamSessionCheckResult
}

func (f *UpdateStatusFrame) stampUpstream() UpstreamType {
	f.Type = UpstreamUpdateStatus
	return UpstreamUpdateStatus
}

// ---------------------------------------------------------------------------
// Server -> agent branches
// ---------------------------------------------------------------------------

// WelcomeFrame answers a HelloFrame and hands the agent its identity and config.
type WelcomeFrame struct {
	TerminalScreenProtocol int            `json:"terminalScreenProtocol"`
	Type                   DownstreamType `json:"type"`
	HostID                 string         `json:"hostId"`
	Config                 AgentConfig    `json:"config"`
	// ServerVersion is the server's own SemVer. Advisory — logged by the agent, never a gate.
	ServerVersion string `json:"serverVersion"`
	// TokenExpiresAt is when the credential this connection was accepted with stops
	// working, RFC 3339, or nil for one that never does.
	//
	// ⚠ A POINTER BECAUSE "NEVER" AND "UNKNOWN" ARE BOTH REAL. A token minted
	// without an expiry has none, and a server too old to send the field says
	// nothing — neither is a date, and a zero value would render as one. It is the
	// server's answer about its own row; the agent only records it, so that
	// `instances` can say a credential is about to lapse before it does rather
	// than after, when the only symptom is a 401 that looks like every other 401.
	TokenExpiresAt *string `json:"tokenExpiresAt,omitempty"`
}

// ConfigFrame re-steers an already-connected agent without a reconnect.
type ConfigFrame struct {
	Type   DownstreamType `json:"type"`
	Config AgentConfig    `json:"config"`
}

// UpdateFrame asks the agent to replace its own binary.
type UpdateFrame struct {
	Type   DownstreamType `json:"type"`
	Update AgentUpdate    `json:"update"`
}

// ExecFrame asks the agent to run one command and report how it went.
type ExecFrame struct {
	Type DownstreamType `json:"type"`
	Exec AgentExec      `json:"exec"`
}

// JobStartFrame asks the agent to start a command that outlives it.
type JobStartFrame struct {
	Type DownstreamType `json:"type"`
	Job  AgentJobStart  `json:"job"`
}

// JobStopFrame asks the agent to end one job and everything it started.
type JobStopFrame struct {
	Type  DownstreamType `json:"type"`
	JobID string         `json:"jobId"`
}

// JobCheckFrame asks where these jobs are; each is answered with a JobStateFrame.
type JobCheckFrame struct {
	Type   DownstreamType `json:"type"`
	JobIDs []string       `json:"jobIds"`
}

// CredentialsFrame carries every credential this host is to have.
type CredentialsFrame struct {
	Type        DownstreamType   `json:"type"`
	Credentials AgentCredentials `json:"credentials"`
}

// AiClisFrame carries every AI CLI this host is to have.
type AiClisFrame struct {
	Type   DownstreamType `json:"type"`
	AiClis AgentAiClis    `json:"aiClis"`
}

// DispatchFrame asks the agent to put work into a session or read its screen.
type DispatchFrame struct {
	Type     DownstreamType `json:"type"`
	Dispatch AgentDispatch  `json:"dispatch"`
}

// SessionCheckFrame asks the agent to check what a session did.
type SessionCheckFrame struct {
	Type  DownstreamType `json:"type"`
	Check SessionCheck   `json:"check"`
}

// TerminalDownstream wraps one browser terminal frame on its way to the PTY.
type TerminalDownstream struct {
	Type  DownstreamType      `json:"type"`
	Frame TerminalClientFrame `json:"frame"`
}

// PingFrame is the server's liveness probe.
type PingFrame struct {
	Type DownstreamType `json:"type"`
	Ts   int64          `json:"ts"`
}

// CollectFrame asks for one immediate pass, so "refresh" does not wait out the interval.
type CollectFrame struct {
	Type DownstreamType `json:"type"`
	What CollectWhat    `json:"what"`
}

// CommitDetailFrame asks for the body and patch of specific commits — the frame
// a click on the graph produces.
type CommitDetailFrame struct {
	Type     DownstreamType `json:"type"`
	RepoPath string         `json:"repoPath"`
	Shas     []string       `json:"shas"`
}

// FileTreeFrame asks which paths existed at one commit.
//
// ⚠ SEPARATE FROM FileContentFrame ON PURPOSE. A tree is one `ls-tree` and a blob
// is one `show` per click; folded into one frame, opening a second file in the
// same commit would re-read the whole tree.
type FileTreeFrame struct {
	Type     DownstreamType `json:"type"`
	RepoPath string         `json:"repoPath"`
	SHA      string         `json:"sha"`
}

// FileContentFrame asks for one file's contents at one commit.
type FileContentFrame struct {
	Type     DownstreamType `json:"type"`
	RepoPath string         `json:"repoPath"`
	SHA      string         `json:"sha"`
	Path     string         `json:"path"`
}

// FsListFrame asks for one directory under the agent user's home.
//
// ⚠ Path IS RELATIVE TO THAT HOME, and an empty string is the home itself. The
// server never names a place on the disk — see FsDir for why that is the whole
// security property rather than a convention.
type FsListFrame struct {
	Type      DownstreamType `json:"type"`
	RequestID string         `json:"requestId"`
	Path      string         `json:"path"`
}

// FsReadFrame asks for one file under the agent user's home.
//
// ⚠ SEPARATE FROM FsListFrame, for the reason FileTreeFrame records: listing a
// directory and reading a file cost different things, and folding them together
// would re-list the directory every time somebody opened another file in it.
type FsReadFrame struct {
	Type      DownstreamType `json:"type"`
	RequestID string         `json:"requestId"`
	Path      string         `json:"path"`
	// Temp addresses Path as an absolute path under the system temporary folder
	// instead of one relative to the home. Absent is false: the home.
	Temp bool `json:"temp"`
}

// FsResolveFrame asks which of these printed paths are files, seen from one
// session's working directory.
//
// ⚠ THE ONE FILES REQUEST WHOSE PATHS ARE NOT HOME-RELATIVE. A program prints
// paths relative to where it runs, which only this host knows; the answer
// (FsResolvedFrame) carries home-relative paths, the only kind every other files
// request accepts, and nothing outside the home is looked at to produce it.
type FsResolveFrame struct {
	Type      DownstreamType `json:"type"`
	RequestID string         `json:"requestId"`
	// Session is a native session id or a tmux session id (`$3`).
	Session string   `json:"session"`
	Paths   []string `json:"paths"`
}

// FsPutFrame writes bytes into a file under the home, at an offset.
//
// ⚠ THE FIRST DELIBERATE WRITE IN THIS CONTRACT. It is a different axis from
// git's read-only stance, not an exception to it: git is read-only because those
// checkouts are somebody's work in progress, while this is a person handling
// files in their own home from a browser instead of the terminal beside it.
type FsPutFrame struct {
	Type      DownstreamType `json:"type"`
	RequestID string         `json:"requestId"`
	Path      string         `json:"path"`
	Offset    int            `json:"offset"`
	// Data is base64, at most FS_CHUNK_BYTES decoded.
	Data string `json:"data"`
	// Create truncates first: this slice starts the file.
	Create bool `json:"create"`
}

// FsDeleteFrame removes one entry under the home.
//
// ⚠ Recursive is never implied by the path being a directory — the two are
// different sentences on screen, and a UI that cannot tell them apart cannot ask
// honestly.
type FsDeleteFrame struct {
	Type      DownstreamType `json:"type"`
	RequestID string         `json:"requestId"`
	Path      string         `json:"path"`
	Recursive bool           `json:"recursive"`
}

// FsGetFrame asks for BYTES of one file, from an offset — for a download or an
// image, as opposed to FsReadFrame's lines for a viewer.
type FsGetFrame struct {
	Type      DownstreamType `json:"type"`
	RequestID string         `json:"requestId"`
	Path      string         `json:"path"`
	// Temp addresses Path as an absolute path under the system temporary folder
	// instead of one relative to the home. Absent is false: the home.
	Temp   bool `json:"temp"`
	Offset int  `json:"offset"`
	Length int  `json:"length"`
}

// DetailAckFrame says "I have these". Details are immutable per sha, so an agent
// that knows what the server already stored never rebuilds them — without this, a
// restarted agent spends its whole per-pass budget re-producing patches the
// server has.
type DetailAckFrame struct {
	Type     DownstreamType `json:"type"`
	RepoPath string         `json:"repoPath"`
	Shas     []string       `json:"shas"`
}

func (f *WelcomeFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamWelcome
	return DownstreamWelcome
}

func (f *ConfigFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamConfig
	return DownstreamConfig
}

func (f *UpdateFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamUpdate
	return DownstreamUpdate
}

func (f *CredentialsFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamCredentials
	return DownstreamCredentials
}

func (f *AiClisFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamAiClis
	return DownstreamAiClis
}

func (f *JobStartFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamJobStart
	return DownstreamJobStart
}

func (f *JobStopFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamJobStop
	return DownstreamJobStop
}

func (f *JobCheckFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamJobCheck
	return DownstreamJobCheck
}

func (f *ExecFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamExec
	return DownstreamExec
}

func (f *DispatchFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamDispatch
	return DownstreamDispatch
}

func (f *SessionCheckFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamSessionCheck
	return DownstreamSessionCheck
}

func (f *TerminalDownstream) stampDownstream() DownstreamType {
	f.Type = DownstreamTerminal
	return DownstreamTerminal
}

func (f *PingFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamPing
	return DownstreamPing
}

func (f *CollectFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamCollect
	return DownstreamCollect
}

func (f *CommitDetailFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamCommitDetail
	return DownstreamCommitDetail
}

func (f *FsListFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamFsList
	return DownstreamFsList
}

func (f *FsResolveFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamFsResolve
	return DownstreamFsResolve
}

func (f *FsReadFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamFsRead
	return DownstreamFsRead
}

func (f *FsGetFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamFsGet
	return DownstreamFsGet
}

func (f *FsPutFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamFsPut
	return DownstreamFsPut
}

func (f *FsDeleteFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamFsDelete
	return DownstreamFsDelete
}

func (f *FileTreeFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamFileTree
	return DownstreamFileTree
}

func (f *FileContentFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamFileContent
	return DownstreamFileContent
}

func (f *DetailAckFrame) stampDownstream() DownstreamType {
	f.Type = DownstreamDetailAck
	return DownstreamDetailAck
}

// ---------------------------------------------------------------------------
// Terminal branches
// ---------------------------------------------------------------------------

// TerminalRestored says why a terminal came back as a new shell. The only reason
// is "reboot": the programs that were running are not revived.
type TerminalRestored struct {
	Reason string `json:"reason"`
}

// TerminalReady says the PTY is up.
type TerminalReady struct {
	// Restored is set when this terminal is a NEW shell reopened under its saved
	// identity because the host restarted. Absent otherwise, and from older agents.
	Restored  *TerminalRestored `json:"restored,omitempty"`
	TmuxID    *string           `json:"tmuxId,omitempty"`
	Backend   *string           `json:"backend,omitempty"`
	SessionID *string           `json:"sessionId,omitempty"`
	// Mouse says that this pane takes TerminalMouse frames. A browser or app sends
	// none without it: an engine from before them ends the pane at one.
	Mouse  *bool              `json:"mouse,omitempty"`
	Type   TerminalServerType `json:"type"`
	TermID string             `json:"termId"`
	Pid    *int               `json:"pid"`
}

type TerminalScreen struct {
	Alternate  *bool              `json:"alternate,omitempty"`
	History    *int               `json:"history,omitempty"`
	Type       TerminalServerType `json:"type"`
	TermID     string             `json:"termId"`
	Data       string             `json:"data"`
	Sequence   int                `json:"sequence"`
	Cols       int                `json:"cols"`
	Rows       int                `json:"rows"`
	CanvasCols int                `json:"canvasCols"`
	CanvasRows int                `json:"canvasRows"`
	X          int                `json:"x"`
	Y          int                `json:"y"`
	Follow     bool               `json:"follow"`
}

func (f *TerminalScreen) stampTerminalServer() TerminalServerType { f.Type = TermScreen; return f.Type }

type TerminalSessionResult struct {
	Name       *string            `json:"name,omitempty"`
	Type       TerminalServerType `json:"type"`
	TermID     string             `json:"termId"`
	Lines      []string           `json:"lines"`
	ScreenOnly bool               `json:"screenOnly"`
	Error      string             `json:"error"`
}

func (f *TerminalSessionResult) stampTerminalServer() TerminalServerType {
	f.Type = TermSessionResult
	return f.Type
}

// TerminalSize is the session's real size and whether the viewer it is sent to
// owns it: the one viewer whose size the session takes.
type TerminalSize struct {
	Type   TerminalServerType `json:"type"`
	TermID string             `json:"termId"`
	Cols   int                `json:"cols"`
	Rows   int                `json:"rows"`
	Owner  bool               `json:"owner"`
}

func (f *TerminalSize) stampTerminalServer() TerminalServerType { f.Type = TermSize; return f.Type }

// TerminalClipboard is text a program copied (OSC 52), for the viewer a person
// has just used. It is never logged.
type TerminalClipboard struct {
	Type   TerminalServerType `json:"type"`
	TermID string             `json:"termId"`
	Text   string             `json:"text"`
}

func (f *TerminalClipboard) stampTerminalServer() TerminalServerType {
	f.Type = TermClipboard
	return f.Type
}

type TerminalViewport struct {
	History int                `json:"history"`
	Type    TerminalClientType `json:"type"`
	TermID  string             `json:"termId"`
	X       int                `json:"x"`
	Y       int                `json:"y"`
	Follow  bool               `json:"follow"`
}

func (f *TerminalViewport) stampTerminalClient() TerminalClientType {
	f.Type = TermViewport
	return f.Type
}

type TerminalSessionControl struct {
	Name      *string            `json:"name,omitempty"`
	Type      TerminalClientType `json:"type"`
	TermID    string             `json:"termId"`
	Action    string             `json:"action"`
	SessionID string             `json:"sessionId"`
	// Untyped, with the action terminate, ends the session only while nobody has typed
	// in it; otherwise the result's error is SESSION_TYPED.
	Untyped *bool `json:"untyped,omitempty"`
}

func (f *TerminalSessionControl) stampTerminalClient() TerminalClientType {
	f.Type = TermSessionControl
	return f.Type
}

// TerminalOutput is a burst of PTY output, already coalesced by the producer.
type TerminalOutput struct {
	Type   TerminalServerType `json:"type"`
	TermID string             `json:"termId"`
	Data   string             `json:"data"`
	// Dropped is bytes the producer had to discard to stay under its buffer cap.
	// A runaway command (a build log, `yes`) outruns any consumer; dropping is the
	// only option left, and saying how much keeps the pane honest instead of
	// silently corrupting the stream.
	Dropped int `json:"dropped"`
}

// TerminalExit reports the shell's exit code (nil when it was signalled).
type TerminalExit struct {
	Type   TerminalServerType `json:"type"`
	TermID string             `json:"termId"`
	Code   *int               `json:"code"`
}

// TerminalError reports a failure to open or keep a PTY.
type TerminalError struct {
	Type    TerminalServerType `json:"type"`
	TermID  string             `json:"termId"`
	Message string             `json:"message"`
}

func (f *TerminalReady) stampTerminalServer() TerminalServerType {
	f.Type = TermReady
	return TermReady
}

func (f *TerminalOutput) stampTerminalServer() TerminalServerType {
	f.Type = TermOutput
	return TermOutput
}

func (f *TerminalExit) stampTerminalServer() TerminalServerType {
	f.Type = TermExit
	return TermExit
}

func (f *TerminalError) stampTerminalServer() TerminalServerType {
	f.Type = TermError
	return TermError
}

// TerminalOpen asks for a PTY attached to a session or a bare shell.
type TerminalOpen struct {
	Type   TerminalClientType `json:"type"`
	TermID string             `json:"termId"`
	Target TerminalTarget     `json:"target"`
}

// TerminalInput is keystrokes.
type TerminalInput struct {
	Source *string            `json:"source,omitempty"`
	Type   TerminalClientType `json:"type"`
	TermID string             `json:"termId"`
	Data   string             `json:"data"`
}

// TerminalMouse is one mouse report in the older encoding, for a program that
// asked for the mouse without SGR. From column 96 on its bytes are no text, so
// TerminalInput cannot carry it. X and Y count from 1.
type TerminalMouse struct {
	Type   TerminalClientType `json:"type"`
	TermID string             `json:"termId"`
	Button int                `json:"button"`
	X      int                `json:"x"`
	Y      int                `json:"y"`
}

func (f *TerminalMouse) stampTerminalClient() TerminalClientType {
	f.Type = TermMouse
	return f.Type
}

// TerminalResize is how big a viewer now is. It sizes the session only when the
// viewer owns it, or when Take asks to make it the owner.
type TerminalResize struct {
	Type   TerminalClientType `json:"type"`
	TermID string             `json:"termId"`
	Cols   int                `json:"cols"`
	Rows   int                `json:"rows"`
	Take   *bool              `json:"take,omitempty"`
}

// TerminalClose tears the pane down.
type TerminalClose struct {
	Type   TerminalClientType `json:"type"`
	TermID string             `json:"termId"`
}

func (f *TerminalOpen) stampTerminalClient() TerminalClientType {
	f.Type = TermOpen
	return TermOpen
}

func (f *TerminalInput) stampTerminalClient() TerminalClientType {
	f.Type = TermInput
	return TermInput
}

func (f *TerminalResize) stampTerminalClient() TerminalClientType {
	f.Type = TermResize
	return TermResize
}

func (f *TerminalClose) stampTerminalClient() TerminalClientType {
	f.Type = TermClose
	return TermClose
}

// ---------------------------------------------------------------------------
// Constructors for the branches that carry a slice
//
// A nil Go slice marshals to `null`, and zod's `.default([])` only fills
// `undefined` — so a struct literal that leaves one of these nil produces a
// frame the server rejects whole. These exist so the caller never has to
// remember that.
// ---------------------------------------------------------------------------

// NewReposFrame returns a repos frame with an empty (not nil) repo list.
func NewReposFrame(ts int64) *ReposFrame {
	return &ReposFrame{Type: UpstreamRepos, Ts: ts, Repos: []RepoSnapshot{}}
}

// NewFsDirFrame and NewFsFileFrame stamp a filesystem answer for the wire.
func NewFsDirFrame(dir FsDir) *FsDirFrame {
	return &FsDirFrame{Type: UpstreamFsDir, Dir: dir}
}

func NewFsFileFrame(file FsFile) *FsFileFrame {
	return &FsFileFrame{Type: UpstreamFsFile, File: file}
}

func NewFsChunkFrame(chunk FsChunk) *FsChunkFrame {
	return &FsChunkFrame{Type: UpstreamFsChunk, Chunk: chunk}
}

func NewFsWroteFrame(wrote FsWrote) *FsWroteFrame {
	return &FsWroteFrame{Type: UpstreamFsWrote, Wrote: wrote}
}

func NewFsRemovedFrame(removed FsRemoved) *FsRemovedFrame {
	return &FsRemovedFrame{Type: UpstreamFsRemoved, Removed: removed}
}

func NewFsResolvedFrame(resolved FsResolved) *FsResolvedFrame {
	return &FsResolvedFrame{Type: UpstreamFsResolved, Resolved: resolved}
}

// NewCommitDetailFrame returns a commitDetail request with an empty sha list.
func NewCommitDetailFrame(repoPath string) *CommitDetailFrame {
	return &CommitDetailFrame{Type: DownstreamCommitDetail, RepoPath: repoPath, Shas: []string{}}
}

// NewDetailAckFrame returns a detailAck with an empty sha list.
func NewDetailAckFrame(repoPath string) *DetailAckFrame {
	return &DetailAckFrame{Type: DownstreamDetailAck, RepoPath: repoPath, Shas: []string{}}
}

// ---------------------------------------------------------------------------
// Decoding
//
// These are the UNCHECKED readers: they assume the bytes already passed the
// schema (validate.go is the only exported way in, and it validates first).
// That is what lets them treat a missing required field as a decode error
// rather than as a shape they have to guess at.
// ---------------------------------------------------------------------------

// discriminator reads just the `type` key. It is read before anything else
// because the schema cannot say which key decides — see the file header.
func discriminator(raw []byte) (string, error) {
	var probe struct {
		Type *string `json:"type"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		return "", fmt.Errorf("frame is not a JSON object with a string `type`: %w", err)
	}
	if probe.Type == nil {
		return "", fmt.Errorf("frame has no `type` discriminator")
	}
	return *probe.Type, nil
}

// Each reader below has the same three steps — pick the branch from `type`,
// unmarshal into it, stamp the discriminator — and the switch is deliberately
// nothing but the branch table, so "which types are in this union" is one
// readable list rather than logic.

func decodeUpstream(raw []byte) (UpstreamFrame, error) {
	kind, err := discriminator(raw)
	if err != nil {
		return nil, err
	}
	var frame UpstreamFrame
	switch UpstreamType(kind) {
	case UpstreamFsTransferResult:
		frame = new(FsTransferResultFrame)
	case UpstreamLocal:
		frame = new(LocalFrame)
	case UpstreamHello:
		frame = new(HelloFrame)
	case UpstreamHeartbeat:
		frame = new(HeartbeatFrame)
	case UpstreamRepos:
		frame = new(ReposFrame)
	case UpstreamTerminal:
		frame = new(TerminalUpstream)
	case UpstreamPong:
		frame = new(PongFrame)
	case UpstreamUpdateStatus:
		frame = new(UpdateStatusFrame)
	case UpstreamExecResult:
		frame = new(ExecResultFrame)
	case UpstreamExecOutput:
		frame = new(ExecOutputFrame)
	case UpstreamJobState:
		frame = new(JobStateFrame)
	case UpstreamCredentialState:
		frame = new(CredentialStateFrame)
	case UpstreamAiCliState:
		frame = new(AiCliStateFrame)
	case UpstreamDispatchResult:
		frame = new(DispatchResultFrame)
	case UpstreamSessionCheckResult:
		frame = new(SessionCheckResultFrame)
	case UpstreamFsResolved:
		frame = new(FsResolvedFrame)
	default:
		return nil, fmt.Errorf("unknown upstream frame type %q", kind)
	}
	if err := json.Unmarshal(raw, frame); err != nil {
		return nil, fmt.Errorf("%s frame: %w", kind, err)
	}
	frame.stampUpstream()
	return frame, nil
}

func decodeDownstream(raw []byte) (DownstreamFrame, error) {
	kind, err := discriminator(raw)
	if err != nil {
		return nil, err
	}
	var frame DownstreamFrame
	switch DownstreamType(kind) {
	case DownstreamFsTransfer:
		frame = new(FsTransferFrame)
	case DownstreamLocalResult:
		frame = new(LocalResultFrame)
	case DownstreamWelcome:
		frame = new(WelcomeFrame)
	case DownstreamConfig:
		frame = new(ConfigFrame)
	case DownstreamUpdate:
		frame = new(UpdateFrame)
	case DownstreamExec:
		frame = new(ExecFrame)
	case DownstreamJobStart:
		frame = new(JobStartFrame)
	case DownstreamJobStop:
		frame = new(JobStopFrame)
	case DownstreamJobCheck:
		frame = new(JobCheckFrame)
	case DownstreamCredentials:
		frame = new(CredentialsFrame)
	case DownstreamAiClis:
		frame = new(AiClisFrame)
	case DownstreamDispatch:
		frame = new(DispatchFrame)
	case DownstreamSessionCheck:
		frame = new(SessionCheckFrame)
	case DownstreamTerminal:
		frame = new(TerminalDownstream)
	case DownstreamPing:
		frame = new(PingFrame)
	case DownstreamCollect:
		frame = new(CollectFrame)
	case DownstreamCommitDetail:
		frame = new(CommitDetailFrame)
	case DownstreamDetailAck:
		frame = new(DetailAckFrame)
	case DownstreamFileTree:
		frame = new(FileTreeFrame)
	case DownstreamFileContent:
		frame = new(FileContentFrame)
	case DownstreamFsList:
		frame = new(FsListFrame)
	case DownstreamFsRead:
		frame = new(FsReadFrame)
	case DownstreamFsGet:
		frame = new(FsGetFrame)
	case DownstreamFsPut:
		frame = new(FsPutFrame)
	case DownstreamFsDelete:
		frame = new(FsDeleteFrame)
	case DownstreamFsResolve:
		frame = new(FsResolveFrame)
	default:
		return nil, fmt.Errorf("unknown downstream frame type %q", kind)
	}
	if err := json.Unmarshal(raw, frame); err != nil {
		return nil, fmt.Errorf("%s frame: %w", kind, err)
	}
	frame.stampDownstream()
	return frame, nil
}

func decodeTerminalServer(raw []byte) (TerminalServerFrame, error) {
	kind, err := discriminator(raw)
	if err != nil {
		return nil, err
	}
	var frame TerminalServerFrame
	switch TerminalServerType(kind) {
	case TermScreen:
		frame = new(TerminalScreen)
	case TermSessionResult:
		frame = new(TerminalSessionResult)
	case TermSize:
		frame = new(TerminalSize)
	case TermClipboard:
		frame = new(TerminalClipboard)
	case TermReady:
		frame = new(TerminalReady)
	case TermOutput:
		frame = new(TerminalOutput)
	case TermExit:
		frame = new(TerminalExit)
	case TermError:
		frame = new(TerminalError)
	default:
		return nil, fmt.Errorf("unknown terminal server frame type %q", kind)
	}
	if err := json.Unmarshal(raw, frame); err != nil {
		return nil, fmt.Errorf("%s frame: %w", kind, err)
	}
	frame.stampTerminalServer()
	return frame, nil
}

func decodeTerminalClient(raw []byte) (TerminalClientFrame, error) {
	kind, err := discriminator(raw)
	if err != nil {
		return nil, err
	}
	var frame TerminalClientFrame
	switch TerminalClientType(kind) {
	case TermViewport:
		frame = new(TerminalViewport)
	case TermSessionControl:
		frame = new(TerminalSessionControl)
	case TermOpen:
		frame = new(TerminalOpen)
	case TermInput:
		frame = new(TerminalInput)
	case TermMouse:
		frame = new(TerminalMouse)
	case TermResize:
		frame = new(TerminalResize)
	case TermClose:
		frame = new(TerminalClose)
	default:
		return nil, fmt.Errorf("unknown terminal client frame type %q", kind)
	}
	if err := json.Unmarshal(raw, frame); err != nil {
		return nil, fmt.Errorf("%s frame: %w", kind, err)
	}
	frame.stampTerminalClient()
	return frame, nil
}

// UnmarshalJSON decodes the nested terminal union by hand: encoding/json cannot
// fill an interface-typed field, so the wrapper reads the inner frame as raw
// bytes and hands them to the union's own reader.
func (f *TerminalUpstream) UnmarshalJSON(data []byte) error {
	var wire struct {
		Type  UpstreamType    `json:"type"`
		Frame json.RawMessage `json:"frame"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	inner, err := decodeTerminalServer(wire.Frame)
	if err != nil {
		return fmt.Errorf("terminal frame: %w", err)
	}
	f.Type, f.Frame = wire.Type, inner
	return nil
}

// UnmarshalJSON decodes the nested terminal union — see TerminalUpstream.
func (f *TerminalDownstream) UnmarshalJSON(data []byte) error {
	var wire struct {
		Type  DownstreamType  `json:"type"`
		Frame json.RawMessage `json:"frame"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	inner, err := decodeTerminalClient(wire.Frame)
	if err != nil {
		return fmt.Errorf("terminal frame: %w", err)
	}
	f.Type, f.Frame = wire.Type, inner
	return nil
}
