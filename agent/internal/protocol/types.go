// Package protocol is the Go side of the agent <-> server contract.
//
// THE SOURCE OF TRUTH IS TYPESCRIPT: packages/protocol/src/index.ts. Three
// programs have to agree on these shapes (the Bun API, the SvelteKit web app
// and this agent), so the shapes are declared once, in zod, and this package is
// a port — not a second opinion. Where the two could disagree, the disagreement
// is caught by data rather than by review:
//
//   - the JSON Schema generated from zod is embedded here and validates every
//     frame at runtime (validate.go),
//   - every schema default is transcribed by a generator, never by hand
//     (gen/main.go -> defaults_gen.go),
//   - a shared conformance corpus proves both languages normalise the same
//     frames to the same values (conformance_test.go).
//
// WHY THAT MACHINERY IS WORTH IT: a mismatch here throws nothing. A field comes
// out 0 instead of null and a host that failed to measure its CPU reads as
// "healthy but idle" on the dashboard (pdmux-work/docs/CONTRACTS.md C3). Silence is the
// failure mode, so the checks have to be mechanical.
//
// TWO RULES DECIDE MOST OF THIS FILE:
//
//  1. NO `omitempty`, with exactly two exceptions. zod fills defaults for keys
//     that are *undefined*, so a key the agent omits is a key the server
//     substitutes — and the two sides only agree if Go sends what zod would
//     have produced. The exceptions are the two genuine optionals
//     (usageWindow.label, terminalTarget.session): they have no default at all,
//     so zod leaves the key ABSENT and Go must too. They are pointers for that
//     reason, not because they are nullable.
//
//  2. EVERY NULLABLE SITE IS A POINTER. `null` means "this measurement failed"
//     and is load-bearing; a zero value would claim the opposite. There are 32
//     of them and none may be a plain int/string/float.
//
// A third rule has no syntax to enforce it: SLICES MUST MARSHAL AS `[]`, NEVER
// `null`. A nil Go slice marshals to `null`, and zod's `.default([])` only fills
// `undefined` — so `capabilities: null` fails the element, fails the array,
// fails the whole `hello`, and the host never registers. Use the generated
// NewXxx constructors (defaults_gen.go), which seed every slice.
package protocol

// ---------------------------------------------------------------------------
// Enumerations
//
// Fixed string sets get a named Go type so a typo is a compile error rather
// than a frame the server drops. The wire values are the zod enum members.
// ---------------------------------------------------------------------------

// AgentCapability is what this build can do, so the server does not offer a
// feature the host cannot serve.
//
// ⚠ An unknown MEMBER is fatal where an unknown FIELD is merely stripped: a
// newer agent inventing a capability an older server does not know fails the
// element, the array, and the whole `hello` — that host silently vanishes from
// the dashboard. Anything that might need to grow independently belongs in its
// own object (see AgentUpdateAbility), not in this enum.
type AgentCapability string

const (
	CapabilityMetrics  AgentCapability = "metrics"
	CapabilitySessions AgentCapability = "sessions"
	CapabilityTerminal AgentCapability = "terminal"
	CapabilityGit      AgentCapability = "git"
	CapabilityUsage    AgentCapability = "usage"
	CapabilityServices AgentCapability = "services"
	// CapabilityExec reports that this agent understands the exec frame. An agent
	// built before it simply omits the value, and the server reads that rather than
	// assuming — an old agent would ignore the frame silently and the caller would
	// wait for an answer that is never coming.
	CapabilityExec AgentCapability = "exec"
	// CapabilityFiles reports that this agent can list a directory and read a file
	// under its user's home. Read the way `exec` is read: an older agent ignores
	// the frame, so the screen has to know not to offer the explorer rather than
	// leave somebody waiting on an answer that is not coming.
	//
	// ⚠ IT ALSO MEANS THE HOME EXISTS. It is announced only when `$HOME` resolved
	// to a real directory — a service account with no home has nothing to browse,
	// and that is a fact about the host rather than an error to report.
	CapabilityFiles         AgentCapability = "files"
	CapabilityFilesTransfer AgentCapability = "files-transfer-v1"
)

// RestartMode names what would start the agent again after it replaces its own
// binary and exits. With no service manager, exiting is a hole it never climbs
// out of — so the server must know not to offer the update button.
type RestartMode string

const (
	RestartSystemd RestartMode = "systemd"
	RestartLaunchd RestartMode = "launchd"
	RestartNone    RestartMode = "none"
)

// DiagnosticLevel grades something the agent cannot fix by itself.
type DiagnosticLevel string

const (
	DiagnosticInfo  DiagnosticLevel = "info"
	DiagnosticWarn  DiagnosticLevel = "warn"
	DiagnosticError DiagnosticLevel = "error"
)

// ProbeStatus is the outcome of probing one registered service port.
type ProbeStatus string

const (
	ProbeUp      ProbeStatus = "up"
	ProbeDown    ProbeStatus = "down"
	ProbeUnknown ProbeStatus = "unknown"
)

// ProbeKind is how the server wants a service port probed.
type ProbeKind string

const (
	ProbeTCP  ProbeKind = "tcp"
	ProbeHTTP ProbeKind = "http"
	ProbeNone ProbeKind = "none"
)

type CloudflaredState string

const (
	CloudflaredOff        CloudflaredState = "off"
	CloudflaredInstalling CloudflaredState = "installing"
	CloudflaredConnecting CloudflaredState = "connecting"
	CloudflaredConnected  CloudflaredState = "connected"
	CloudflaredFailed     CloudflaredState = "failed"
)

// GitRefKind separates the three namespaces a ref can live in.
type GitRefKind string

const (
	GitRefLocal  GitRefKind = "local"
	GitRefRemote GitRefKind = "remote"
	GitRefTag    GitRefKind = "tag"
)

// DiffStatus is git's own letter for what happened to a file.
type DiffStatus string

const (
	DiffAdded    DiffStatus = "A"
	DiffModified DiffStatus = "M"
	DiffDeleted  DiffStatus = "D"
	DiffRenamed  DiffStatus = "R"
)

// UpdatePhase is both progress and outcome of a remote update.
//
// WHO SENDS WHICH: `done` comes from the NEW binary once it has completed its
// own handshake, `rolledBack` from the OLD one after it restored itself. Every
// outcome is reported by an agent that is connected, so the server never has to
// infer failure from silence — the reading that turns a slow host into a false
// alarm.
type UpdatePhase string

const (
	PhaseAccepted    UpdatePhase = "accepted"
	PhaseDownloading UpdatePhase = "downloading"
	PhaseVerifying   UpdatePhase = "verifying"
	PhaseSwapping    UpdatePhase = "swapping"
	PhaseRestarting  UpdatePhase = "restarting"
	PhaseDone        UpdatePhase = "done"
	PhaseFailed      UpdatePhase = "failed"
	PhaseRolledBack  UpdatePhase = "rolledBack"
)

// TerminalKind is what a terminal attaches to.
type TerminalKind string

const (
	// TerminalSession attaches to (or creates) a named multiplexer session —
	// it survives a dropped connection, which is why it is the default.
	TerminalSession TerminalKind = "session"
	// TerminalShell is a bare login shell; it dies with the connection (the UI warns).
	TerminalShell TerminalKind = "shell"
)

// CollectWhat asks for one immediate pass, so "refresh" does not wait out the
// configured interval.
type CollectWhat string

const (
	CollectHeartbeat CollectWhat = "heartbeat"
	CollectRepos     CollectWhat = "repos"
	// CollectRemote leaves the machine, which is why it is never on the agent's own
	// timer: it only ever arrives because somebody pressed a button.
	CollectRemote CollectWhat = "remote"
)

// ---------------------------------------------------------------------------
// Primitives and host state
// ---------------------------------------------------------------------------

// MuxSession is a terminal multiplexer session on the host (tmux today; the
// shape is generic on purpose — `attached` and `windows` are what a target
// picker needs to show).
type MuxSession struct {
	// Display hints only. These never establish that a session accepts input.
	Shell             *string `json:"shell,omitempty"`
	ForegroundProgram *string `json:"foregroundProgram,omitempty"`
	TmuxID            *string `json:"tmuxId,omitempty"`
	Backend           *string `json:"backend,omitempty"`
	SessionID         *string `json:"sessionId,omitempty"`
	Name              string  `json:"name"`
	Attached          int     `json:"attached"`
	Windows           int     `json:"windows"`
	// CreatedAt is when the session was created, in seconds: it tells a session from one
	// that has the same id after the tmux server or, for a native session, the machine
	// started again. nil where the tmux server or the session engine does not say.
	CreatedAt *int64 `json:"createdAt,omitempty"`
	// Activity is what the session is doing. Absent — not "unknown" — when the
	// agent did not look, so an older server and a platform without process
	// reading both see the same thing as before.
	Activity *MuxActivity `json:"activity,omitempty"`
}

// MuxActivity is what a session is doing, as the agent judged it.
//
// State and Source are OPEN STRINGS in the contract: a heartbeat that fails
// validation takes the host off the dashboard, so a state a newer agent adds has
// to reach an older server as a value it shows as unknown. Every other field has
// no default and is omitted when unknown, exactly as zod leaves the key absent.
type MuxActivity struct {
	State        string  `json:"state"`
	Source       string  `json:"source"`
	Profile      *string `json:"profile,omitempty"`
	Program      *string `json:"program,omitempty"`
	Since        *int64  `json:"since,omitempty"`
	LastOutputAt *int64  `json:"lastOutputAt,omitempty"`
	HumanInputAt *int64  `json:"humanInputAt,omitempty"`
	Model        *string `json:"model,omitempty"`
	Effort       *string `json:"effort,omitempty"`
	// PermissionMode is the permission mode the AI CLI's screen shows, by its
	// profile's `shown` patterns; absent when it shows none the profile knows.
	PermissionMode *string `json:"permissionMode,omitempty"`
	// Ask is what the AI CLI is asking; only while State is waiting and a hook said so.
	Ask *MuxAsk `json:"ask,omitempty"`
	// Ended is how the last turn ended (stop, interrupt, failure); only while idle.
	Ended *string `json:"ended,omitempty"`
	// HumanInputBy says what HumanInputAt was; absent with it, and from older agents.
	HumanInputBy *MuxHumanInput `json:"humanInputBy,omitempty"`
	// HumanAnswerAt is when a person last answered the CLI's own question through a
	// pdmux viewer (whole seconds); such keys do not move HumanInputAt. Absent when
	// nobody has, and from older agents.
	HumanAnswerAt *int64 `json:"humanAnswerAt,omitempty"`
	// TakesPrompts says the AI CLI can be given a person's words by its own means
	// (AgentDispatch.Inlet); absent when it cannot, and from older agents.
	TakesPrompts *bool `json:"takesPrompts,omitempty"`
	// Conversation is the AI CLI's current conversation, as its hooks named it;
	// absent without hooks, before the first hook, and from older agents.
	Conversation *MuxConversation `json:"conversation,omitempty"`
	// Background is what the AI CLI said it left running when its turn ended;
	// only while State is idle. Absent means unknown, and a zero count none.
	Background *MuxBackground `json:"background,omitempty"`
	// DraftIsLastSent, only on an interrupt dispatch's answer while State is
	// draft, says whether the input box holds exactly the last text the agent
	// typed into the session (activity.BoxHolds). Never in a heartbeat.
	DraftIsLastSent *bool `json:"draftIsLastSent,omitempty"`
}

// MuxBackground counts what an AI CLI left running at the end of its turn:
// Agents end by themselves and wake the CLI (subagents, the CLI's workflows),
// Others may never end (commands, monitors, kinds not known). Counts only: a
// task's words stay in the hook. Each is at most 999 (the contract's range),
// since a session the server refuses takes the whole heartbeat with it.
type MuxBackground struct {
	Agents int `json:"agents"`
	Others int `json:"others"`
}

// MuxConversation names the AI CLI's conversation: its id, and the path of its
// transcript on the host. Identifiers and a path only: nothing of what was said
// leaves the host. The agent sends only values the contract takes (activity's
// conversationID and conversationTranscript), since a session the server
// refuses takes the whole heartbeat with it.
type MuxConversation struct {
	ID         string  `json:"id"`
	Transcript *string `json:"transcript,omitempty"`
}

// MuxHumanInput is what a person's latest input was. Source is an OPEN STRING,
// like State: `keys` (typed through a pdmux terminal; the native engine stamps
// them) or `prompt` (a prompt submitted in the AI CLI, as its hooks reported it).
// Tag is the tag a prompt began with when it is not one the CLI is known to
// submit itself; Origin is how the CLI's transcript says the prompt came in. The
// prompt's text never leaves the host.
type MuxHumanInput struct {
	Source string  `json:"source"`
	Tag    *string `json:"tag,omitempty"`
	Origin *string `json:"origin,omitempty"`
}

// MuxAsk is what an AI CLI is asking, as its hooks reported it. Every string is
// cut to the contract's bound on a UTF-8 boundary; Truncated says Text was cut.
type MuxAsk struct {
	Kind      string           `json:"kind"`
	Tool      *string          `json:"tool,omitempty"`
	Text      string           `json:"text"`
	Path      *string          `json:"path,omitempty"`
	Questions []MuxAskQuestion `json:"questions"`
	Truncated *bool            `json:"truncated,omitempty"`
	// ID names this occurrence: new each time the CLI asks, also when it asks the
	// same thing again. An answer names it (AgentDispatch.AskID).
	ID *string `json:"id,omitempty"`
	// Mode is the CLI's permission mode when it asked, its own word.
	Mode *string `json:"mode,omitempty"`
}

// MuxAskQuestion is one question of a `question` ask.
type MuxAskQuestion struct {
	Header  *string        `json:"header,omitempty"`
	Text    string         `json:"text"`
	Options []MuxAskOption `json:"options"`
	Multi   *bool          `json:"multi,omitempty"`
}

// MuxAskOption is one choice of a question.
type MuxAskOption struct {
	Label       string  `json:"label"`
	Description *string `json:"description,omitempty"`
}

// UsageWindow is one usage window reported by a coding agent (e.g. a session
// window and a weekly window).
//
// BOTH POLARITIES TRAVEL: providers disagree — one reports what is left, the
// other what is spent — and a card should always draw "remaining". Keeping both
// means a tooltip can show the number the provider's own UI shows.
type UsageWindow struct {
	// Key is a stable key chosen by the provider adapter, e.g. `session`, `weekly`.
	Key string `json:"key"`
	// Label is a fallback for a UI with no translation for Key. One of the two
	// fields in the whole protocol with no default: when it is absent zod leaves
	// the KEY ABSENT, so Go must omit it too rather than send "".
	Label        *string `json:"label,omitempty"`
	UsedPct      *int    `json:"usedPct"`
	RemainingPct *int    `json:"remainingPct"`
	// ResetsAt is when this window resets. A window whose reset already passed is dropped.
	ResetsAt *int64 `json:"resetsAt"`
}

// AgentUsage is one provider's token budget as last measured on this host.
type AgentUsage struct {
	// Provider is a provider id, e.g. the CLI's binary name. The core stays provider-neutral.
	Provider string `json:"provider"`
	// Account names the account these numbers belong to, as the source says —
	// a label a usage wrapper writes, never anything read from a credential.
	// Omitted when the source does not say.
	Account *string `json:"account,omitempty"`
	// Processes is the live process count for that provider (exact name match, not a cmdline grep).
	Processes int `json:"processes"`
	// Ts is when the numbers were taken — a stale snapshot is dimmed, not hidden.
	Ts      *int64        `json:"ts"`
	Windows []UsageWindow `json:"windows"`
	// ResetAt is when the last of the windows the source reported has reset, sent
	// with no windows once every one of them has. nil omits the key, which says only
	// that no budget was read. Ts is never after it.
	ResetAt *int64 `json:"resetAt,omitempty"`
}

// ServiceProbe is the result of probing one registered service port on the host.
type ServiceProbe struct {
	// ID is the server-assigned service id, echoed back so the UI can join without guessing.
	ID        string      `json:"id"`
	Status    ProbeStatus `json:"status"`
	LatencyMs *int        `json:"latencyMs"`
}

// Listener is a TCP port the host is currently listening on — discovered, not
// registered.
//
// ⚠ NO PID FIELD, DELIBERATELY. A pid cannot be read off a screen usefully and
// shipping the host's process table to a remote dashboard discloses more than
// this product needs to. The process NAME is what a person reads the row by.
type Listener struct {
	Port int `json:"port"`
	// Process is the executable name, not a command line — an argv can carry a token.
	Process string `json:"process"`
	// LoopbackOnly means nothing off the host reaches it today. A service bound
	// to 127.0.0.1 is often unauthenticated for exactly that reason.
	LoopbackOnly bool `json:"loopbackOnly"`
}

// Resource is resource usage. Absolute bytes travel WITH the percentages: a
// tooltip wants "12Gi/30Gi" and a percentage alone cannot produce it.
//
// Every field is a pointer because every one of them can fail to be measured,
// and `null` is the only honest way to say so. The byte and load fields are
// `number` (not `int`) in the contract, hence float64.
//
// ⚠ THE SWAP FIELDS HAVE A THIRD STATE THE OTHERS DO NOT. A host with swap
// turned off measures perfectly — total 0, used 0 — so its byte fields are set
// and only the percentage is a judgement call. See collect.SwapReading for which
// way that call goes and why.
type Resource struct {
	CPUPct         *int     `json:"cpuPct"`
	MemPct         *int     `json:"memPct"`
	DiskPct        *int     `json:"diskPct"`
	MemUsedBytes   *float64 `json:"memUsedBytes"`
	MemTotalBytes  *float64 `json:"memTotalBytes"`
	DiskUsedBytes  *float64 `json:"diskUsedBytes"`
	DiskTotalBytes *float64 `json:"diskTotalBytes"`
	SwapPct        *int     `json:"swapPct"`
	SwapUsedBytes  *float64 `json:"swapUsedBytes"`
	SwapTotalBytes *float64 `json:"swapTotalBytes"`
	Load1          *float64 `json:"load1"`
	UptimeSec      *int64   `json:"uptimeSec"`
}

// AgentDiagnostic is something the agent cannot fix by itself and the operator
// should see: git is missing, the state directory is unwritable, the PTY fell
// back to a limited mode. Without this it only shows up in `doctor` output on
// the host — which nobody runs until they already suspect a problem.
type AgentDiagnostic struct {
	Level DiagnosticLevel `json:"level"`
	// Code is a stable code so a UI can translate it; Message is the fallback.
	Code string `json:"code"`
	// Message is rendered in a browser: never put a token, a path outside the
	// server-given config, or a hostname nobody asked for in here.
	Message string `json:"message"`
}

// CloudflaredStatus is the state of the connector process managed by this agent.
type CloudflaredStatus struct {
	State     CloudflaredState `json:"state"`
	Version   *string          `json:"version"`
	ErrorCode *string          `json:"errorCode"`
}

// Heartbeat is what a host looks like right now.
type Heartbeat struct {
	Ts       int64          `json:"ts"`
	Resource Resource       `json:"resource"`
	Sessions []MuxSession   `json:"sessions"`
	Usage    []AgentUsage   `json:"usage"`
	Services []ServiceProbe `json:"services"`
	// Listeners are ports discovered listening on the host.
	//
	// ⚠ A POINTER SO THAT "DID NOT LOOK" AND "FOUND NONE" STAY DIFFERENT ON THE
	// WIRE. nil omits the key, which is what an agent too old to know about this
	// field produces; a pointer to an empty slice still marshals as `[]`, which is
	// this agent saying it looked and found nothing. Collapsing the two made the
	// dashboard tell a host's owner "nothing is listening" about a host nobody had
	// asked. Always set it — even to an empty slice.
	//
	// ⚠ THE CONTRACT'S CAP IS A REJECTION, NOT A TRUNCATION — too many entries
	// fails the whole heartbeat and takes the resource bars and sessions with
	// it. Truncate before sending; see collect.MaxListeners.
	Listeners *[]Listener `json:"listeners,omitempty"`
	// Diagnostics are degraded capabilities on the host — surfaced on the card, not just in logs.
	Diagnostics []AgentDiagnostic `json:"diagnostics"`
	Cloudflared CloudflaredStatus `json:"cloudflared"`
	// AIPrograms is a newer look at the installed AI CLIs. nil omits the key,
	// which says "nothing new since hello" — the server keeps what it has.
	AIPrograms *AiPrograms `json:"aiPrograms,omitempty"`
	// HookState is whether each AI CLI has the hooks pdmux relies on. nil omits
	// the key, which says "nothing new since the last beat that carried it".
	HookState *HookState `json:"hookState,omitempty"`
	// Notices are notifications programs raised since the last heartbeat that
	// carried them. nil omits the key, which is what a beat with none sends;
	// an older server strips it anyway.
	//
	// ⚠ THE CAPS ARE REJECTIONS, NOT TRUNCATIONS: more than
	// SessionNoticeCapsMaxPerHeartbeat, or a title or body longer than its cap in
	// runes (zod and JSON Schema count code points), fails the whole heartbeat.
	Notices *[]SessionNotice `json:"notices,omitempty"`
	// NativeListed says the native engine answered for this beat, so Sessions holds
	// every native session there is, none included. nil is "not known", never "none".
	// false: Sessions names some, and an engine that may hold others did not answer.
	NativeListed *bool `json:"nativeListed,omitempty"`
}

// SessionNotice is one notification a program in a terminal raised (OSC 9,
// OSC 777, OSC 99 or a bell). Session is the session's key as in Sessions:
// SessionID for a native session, TmuxID for tmux. At is Unix milliseconds on
// the host. Source is an open string. Title and Body are plain text; nil
// omits them (a bell has neither).
type SessionNotice struct {
	Session string  `json:"session"`
	At      int64   `json:"at"`
	Source  string  `json:"source"`
	Title   *string `json:"title,omitempty"`
	Body    *string `json:"body,omitempty"`
}

// AiPrograms is the AI CLIs installed on the host, as of one look. Absent (a
// nil pointer where it is carried) is an agent that has not looked; an empty
// Programs is one that looked and found none, so Programs is always a slice.
type AiPrograms struct {
	CheckedAt int64       `json:"checkedAt"`
	Programs  []AiProgram `json:"programs"`
}

// AiProgram is one installed AI CLI. Version is null when `--version` did not
// answer in time. Models is a pointer so that "this CLI has no list" (nil,
// omitted) and "it listed none" stay apart on the wire.
//
// ⚠ THE MODEL CAP IS A REJECTION, NOT A TRUNCATION: more than
// AiProgramModelsMax fails the whole frame. Truncate before sending.
type AiProgram struct {
	ID      string    `json:"id"`
	Version *string   `json:"version"`
	Models  *[]string `json:"models,omitempty"`
	// OffPath says that a shell on the host does not find the CLI that pdmux installed,
	// though ~/.local/bin holds it. nil otherwise, and where the shell did not answer.
	OffPath *bool `json:"offPath,omitempty"`
}

// HookState is the hook state of every program the agent supports hooks for,
// as of one look. Programs is always a slice.
type HookState struct {
	CheckedAt int64         `json:"checkedAt"`
	Programs  []HookProgram `json:"programs"`
	// Bin is the agent's own file, for the one command a person is shown and pastes
	// into a shell: an absolute path with no control or format character (see
	// HookTextOK), or left out. The reader quotes it.
	Bin *string `json:"bin,omitempty"`
	// User is the account the agent runs as, shown beside that command; left out
	// when it is not known or not HookTextOK.
	User *string `json:"user,omitempty"`
}

// HookProgram is whether one AI CLI has the hooks pdmux relies on. State is an
// OPEN STRING (installed, partial, absent, unknown): a state a newer agent adds
// must reach an older server as data. Found and Expected count hook events and
// are nil where there is nothing to count; Version is null when no CLI answered.
// Missing names, for partial only, the events of the agent's own list the
// settings file lacks; never text from the file. It is a pointer because the
// contract gives the key no default: absent and empty stay distinct.
type HookProgram struct {
	ID       string    `json:"id"`
	State    string    `json:"state"`
	Found    *int      `json:"found,omitempty"`
	Expected *int      `json:"expected,omitempty"`
	Missing  *[]string `json:"missing,omitempty"`
	Version  *string   `json:"version"`
	// By is who put them there: agent, person or both.
	By *string `json:"by,omitempty"`
	// At is when the agent wrote its hooks.
	At *int64 `json:"at,omitempty"`
	// Reason is why the agent did not install or repair them: a code, never a path
	// or text from the user's files.
	Reason *string `json:"reason,omitempty"`
	// SeenAt is when a hook of this CLI last ran.
	SeenAt *int64 `json:"seenAt,omitempty"`
}

// ---------------------------------------------------------------------------
// Git — read-only snapshots
// ---------------------------------------------------------------------------

// GitRef is one branch, remote-tracking branch or tag.
type GitRef struct {
	Name     string     `json:"name"`
	Kind     GitRefKind `json:"kind"`
	Sha      string     `json:"sha"`
	Upstream *string    `json:"upstream"`
	Ahead    *int       `json:"ahead"`
	Behind   *int       `json:"behind"`
	// Gone marks an upstream branch that no longer exists on the remote — a
	// branch you can only push anew.
	Gone bool `json:"gone"`
}

// GitCommit is a row in the graph — and nothing more. The message body, the file
// list and the patch are fetched when a commit is clicked: they were 58% of the
// feed when they travelled with the list, and none of it is rendered before that
// click.
type GitCommit struct {
	Sha     string   `json:"sha"`
	Parents []string `json:"parents"`
	Refs    []string `json:"refs"`
	Author  string   `json:"author"`
	Date    *int64   `json:"date"`
	Subject string   `json:"subject"`
}

// GitStatusFile is one entry of `git status --porcelain=v2`.
type GitStatusFile struct {
	Path string `json:"path"`
	// X and Y are porcelain v2 index/worktree letters; `?` for untracked.
	//
	// ⚠ They default to a SPACE, not to "". The contract only caps the length,
	// so Go's zero string is ACCEPTED and stored as an empty letter — no error
	// anywhere. Build these through NewGitStatusFile, never as a bare literal.
	X string `json:"x"`
	Y string `json:"y"`
}

// GitUncommitted summarises work in the tree that is not committed yet.
type GitUncommitted struct {
	Staged    int             `json:"staged"`
	Unstaged  int             `json:"unstaged"`
	Untracked int             `json:"untracked"`
	Conflicts int             `json:"conflicts"`
	Total     int             `json:"total"`
	Files     []GitStatusFile `json:"files"`
	// Dropped counts entries left out by the cap — a truncated list must not read as complete.
	Dropped int `json:"dropped"`
	// Submodules counts submodule pointers that moved. Counted separately because
	// a dirty submodule is invisible in the file list yet is exactly what makes a
	// "clean" checkout commit something unexpected.
	Submodules int `json:"submodules"`
}

// GitHead is where the checkout is standing.
type GitHead struct {
	Branch   *string `json:"branch"`
	Sha      *string `json:"sha"`
	Detached bool    `json:"detached"`
	Upstream *string `json:"upstream"`
	Ahead    *int    `json:"ahead"`
	Behind   *int    `json:"behind"`
}

// DiffFile is one patched file inside a commit or working-tree diff.
type DiffFile struct {
	Path    string     `json:"path"`
	OldPath *string    `json:"oldPath"`
	Status  DiffStatus `json:"status"`
	Add     int        `json:"add"`
	Del     int        `json:"del"`
	Binary  bool       `json:"binary"`
	// Truncated says the patch was clipped by the caps in consts_gen.go; the flag
	// keeps a partial patch honest.
	Truncated bool     `json:"truncated"`
	Lines     []string `json:"lines"`
}

// CommitDetail is the body and patch of one commit, produced on demand.
type CommitDetail struct {
	Sha           string     `json:"sha"`
	Subject       string     `json:"subject"`
	Body          string     `json:"body"`
	BodyTruncated bool       `json:"bodyTruncated"`
	Files         []DiffFile `json:"files"`
	// Dropped counts files left out by the byte cap — a count, so the UI can say how many.
	Dropped   int  `json:"dropped"`
	Truncated bool `json:"truncated"`
	// Empty records that a merge shown against its first parent has no patch.
	// Storing that fact is what stops it being recomputed on every single pass.
	Empty bool `json:"empty"`
	// AuthorEmail and the committer trio are ONLY what the graph row lacks: the
	// row already carries the author's name and date, and repeating them here pays
	// for the same bytes twice on the payload this contract was trimmed to keep
	// small. The committer usually equals the author — it differs after a rebase or
	// a cherry-pick, which is exactly when it is worth drawing.
	AuthorEmail    string `json:"authorEmail"`
	Committer      string `json:"committer"`
	CommitterEmail string `json:"committerEmail"`
	CommitterDate  *int64 `json:"committerDate"`
}

// WorkingDiff is the patch of the working tree, rewritten every pass.
type WorkingDiff struct {
	Staged    []DiffFile `json:"staged"`
	Unstaged  []DiffFile `json:"unstaged"`
	Untracked []DiffFile `json:"untracked"`
	Dropped   int        `json:"dropped"`
	Truncated bool       `json:"truncated"`
}

// GitRemoteRef is a ref as the REMOTE advertises it right now.
//
// ⚠ NOT GitRef, AND THE DIFFERENCE IS THE POINT. GitRef is a LOCAL pointer —
// including `refs/remotes/*`, which is a remote-TRACKING ref and therefore as old
// as the last fetch somebody ran. This one comes from asking the remote itself.
//
// ⚠ IT CARRIES A SHA AND NOT A DISTANCE. `ls-remote` downloads no objects, so
// "the local ref points somewhere else" is knowable and "you are three commits
// behind" is not.
type GitRemoteRef struct {
	Name string     `json:"name"`
	SHA  string     `json:"sha"`
	Kind RemoteKind `json:"kind"`
}

// RemoteKind is what the remote advertised: a branch or a tag.
type RemoteKind string

const (
	RemoteBranch RemoteKind = "branch"
	RemoteTag    RemoteKind = "tag"
)

// GitRemoteCheck is the result of one remote check, or the reason there is none.
type GitRemoteCheck struct {
	CheckedAt int64          `json:"checkedAt"`
	Refs      []GitRemoteRef `json:"refs"`
	// Error is set when the remote could not be reached — no remote, no network,
	// no credentials. A reachable remote with no refs is an empty list, not an error.
	Error *string `json:"error"`
}

// GitTreeEntry is one path in a repository as it stood at a commit.
type GitTreeEntry struct {
	Path string `json:"path"`
	// Size is the blob size in bytes, as `ls-tree --long` reports it.
	Size int `json:"size"`
}

// GitTree is a repository's whole file list at one commit.
//
// ⚠ NOT COLLECTED ON THE TIMER. The tree of a large checkout is thousands of
// paths and nobody has opened the commit; it arrives only because somebody
// clicked, the same way a remote check does.
type GitTree struct {
	SHA     string         `json:"sha"`
	Entries []GitTreeEntry `json:"entries"`
	// Dropped counts paths left out by the entry cap, so the UI can say how many.
	Dropped   int  `json:"dropped"`
	Truncated bool `json:"truncated"`
	// Error is set when the tree could not be read at all.
	Error *string `json:"error"`
}

// GitBlob is one file's contents at one commit.
//
// ⚠ Binary is an ANSWER, not a failure: a PNG has no lines to show, and sending
// its bytes to a browser that will render none of them is the payload this
// contract keeps trimming.
type GitBlob struct {
	SHA       string   `json:"sha"`
	Path      string   `json:"path"`
	Lines     []string `json:"lines"`
	Binary    bool     `json:"binary"`
	Truncated bool     `json:"truncated"`
	// Bytes is the size on disk, so "truncated" can say how much was left.
	Bytes int     `json:"bytes"`
	Error *string `json:"error"`
}

// FsEntry is one entry of a directory on this host.
//
// ⚠ Symlink is REPORTED, NOT RESOLVED. The agent browses through a root handle
// that cannot leave the home directory, so a link pointing outside it simply
// fails to open — and a reader who was not told it was a link reads that refusal
// as a bug. Saying so up front turns it into a fact about the file.
type FsTransferEntry struct {
	Path     string `json:"path"`
	Kind     string `json:"kind"`
	Size     int    `json:"size"`
	Modified string `json:"modified"`
}

type FsTransferRequest struct {
	RequestID  string `json:"requestId"`
	TransferID string `json:"transferId"`
	EntryID    string `json:"entryId"`
	Action     string `json:"action"`
	Path       string `json:"path"`
	Offset     int    `json:"offset"`
	Size       int    `json:"size"`
	Data       string `json:"data"`
	Digest     string `json:"digest"`
	Modified   string `json:"modified"`
	Replace    bool   `json:"replace"`
}

type FsTransferResult struct {
	RequestID  string            `json:"requestId"`
	TransferID string            `json:"transferId"`
	EntryID    string            `json:"entryId"`
	Entries    []FsTransferEntry `json:"entries"`
	Next       *int              `json:"next"`
	Offset     int               `json:"offset"`
	Committed  bool              `json:"committed"`
	Data       string            `json:"data"`
	Digest     string            `json:"digest"`
	Error      *string           `json:"error"`
}

type FsEntry struct {
	Name    string `json:"name"`
	Dir     bool   `json:"dir"`
	Symlink bool   `json:"symlink"`
	Size    int    `json:"size"`
	// Modified is unix seconds, for a column that says how fresh something is.
	Modified int `json:"modified"`
	// Mode is the permission bits the kernel reports, as an octal number (0o644).
	//
	// ⚠ 0 MEANS "NOT REPORTED", NOT `---------`. A stat that failed leaves this at
	// its zero value, and so does an agent that predates the field — the contract
	// says the screen must then say it does not know rather than draw a mode
	// nobody measured.
	Mode int `json:"mode"`
}

// FsDir is one directory of this host, as it is right now.
//
// ⚠ Path IS RELATIVE TO THE HOME DIRECTORY, ALWAYS. The server never names a
// place on the disk: it names a path inside a root this agent opened for itself,
// and every name is resolved through that handle — so `..`, an absolute path and
// a symlink out of the tree are refused by construction rather than by a check.
//
// ⚠ AND UNLIKE A GIT TREE, THIS IS TRUE ONLY FOR AN INSTANT. A tree is immutable
// per sha and can be stored and re-served forever; this answers "what is there
// now" and must never be cached the same way.
type FsDir struct {
	// RequestID echoes the request's id.
	//
	// ⚠ CORRELATION CANNOT BE BY PATH, and that is the difference from a git tree.
	// A tree is immutable per sha, so any answer for a sha is the right one. A
	// directory is true for an instant: two reads of the same path a second apart
	// are different answers, and matching on the path alone would let a stale one
	// settle a newer request.
	RequestID string `json:"requestId"`
	Path      string `json:"path"`
	// Home is the absolute home directory Path is relative to, for DISPLAY only.
	//
	// ⚠ NOTHING SENDS IT BACK. Requests stay relative to the root handle; this
	// exists so a path bar can show what `pwd` would print, and so a pasted
	// absolute path can be read as a place inside the home.
	Home    string    `json:"home"`
	Entries []FsEntry `json:"entries"`
	// Dropped counts entries left out by the cap, so the UI can say how many.
	Dropped   int  `json:"dropped"`
	Truncated bool `json:"truncated"`
	// Error is set when the directory could not be read at all, refusals included.
	Error *string `json:"error"`
}

// FsFile is one file from this host's disk, shaped like GitBlob for one viewer.
type FsFile struct {
	RequestID string   `json:"requestId"`
	Path      string   `json:"path"`
	Lines     []string `json:"lines"`
	Binary    bool     `json:"binary"`
	Truncated bool     `json:"truncated"`
	// Bytes is the size on disk, so "truncated" can say how much was left.
	Bytes int     `json:"bytes"`
	Error *string `json:"error"`
}

// FsChunk is one slice of a file, addressed by byte offset.
//
// ⚠ THE OFFSET IS WHY RESUME NEEDS NO STATE. Nothing is held between slices, so a
// download that stops halfway leaves nothing on the host and is resumed by asking
// for the next offset.
type FsChunk struct {
	RequestID string `json:"requestId"`
	Path      string `json:"path"`
	Offset    int    `json:"offset"`
	// Data is base64. Empty at or past the end, which is not an error.
	Data string `json:"data"`
	// Size is the whole file, so a caller can set Content-Length from slice one.
	Size int `json:"size"`
	// EOF says nothing follows this slice.
	EOF   bool    `json:"eof"`
	Error *string `json:"error"`
}

// FsWrote is what a write did.
//
// ⚠ IT CARRIES NO CONTENT, EVER — not the bytes, not a preview. The MCP gateway
// states the same rule for command arguments; a file being uploaded is that
// surface exactly.
type FsWrote struct {
	RequestID string `json:"requestId"`
	Path      string `json:"path"`
	// Written counts bytes accepted in THIS request.
	Written int `json:"written"`
	// Size is the file afterwards, so a caller can verify a sliced upload.
	Size  int     `json:"size"`
	Error *string `json:"error"`
}

// FsRemoved is what a delete did. `Removed` counts entries actually unlinked, so
// "nothing was there" and "one file went" stay different answers.
type FsRemoved struct {
	RequestID string  `json:"requestId"`
	Path      string  `json:"path"`
	Removed   int     `json:"removed"`
	Error     *string `json:"error"`
}

// FsResolvedEntry is one printed path and what it is on this host.
//
// File is a path RELATIVE TO THE HOME, the address FsReadFrame takes, or nil for
// anything that is not a regular file the agent may open. ⚠ THE REASONS ARE NOT
// TOLD APART: missing, a directory, outside the home and refused by the fence
// all read the same, so the answer is no existence oracle for the rest of the disk.
type FsResolvedEntry struct {
	Path string  `json:"path"`
	File *string `json:"file"`
	// Temp is an absolute path of a file under the system temporary folder, with
	// File nil: `temp: true` in FsReadFrame and FsGetFrame opens it. Its own field,
	// so an older server (which drops a key it does not know) reads File nil.
	Temp *string `json:"temp"`
}

// FsResolved answers one fsResolve: one entry per asked path, in order.
type FsResolved struct {
	RequestID string            `json:"requestId"`
	Entries   []FsResolvedEntry `json:"entries"`
}

// RepoSnapshot is one checkout as of one collector pass.
type RepoSnapshot struct {
	// Path is the stable identity of the checkout on that host.
	Path string `json:"path"`
	// Name is the display name — the checkout's directory, or a submodule's path.
	Name    string      `json:"name"`
	Ts      int64       `json:"ts"`
	Head    GitHead     `json:"head"`
	Refs    []GitRef    `json:"refs"`
	Commits []GitCommit `json:"commits"`
	// Uncommitted is nil when the status could not be READ; an empty object means
	// it was read and the tree is clean. Collapsing the two loses the difference
	// between "unknown" and "nothing to do".
	Uncommitted *GitUncommitted `json:"uncommitted"`
	// Truncated is true when the window hid older history.
	Truncated bool `json:"truncated"`
	Limit     int  `json:"limit"`
	// Details are commit details produced in THIS pass (bounded by the server's budget).
	Details []CommitDetail `json:"details"`
	// WorkingDiff is nil once the tree is clean.
	WorkingDiff *WorkingDiff `json:"workingDiff"`
	// Pending counts commits in the window that still have no detail anywhere — the UI says so.
	Pending int `json:"pending"`
	// Partial is true when this frame answers a `commitDetail` request and carries
	// ONLY Details. Without it, replying to one click costs a full graph rebuild
	// (refs + every row) that the server already has.
	Partial bool    `json:"partial"`
	Error   *string `json:"error"`
	// Origin is the repository's address as `host/path`, made on this host from
	// the `origin` remote (else the only remote) with every credential dropped
	// (git.NormalizeOrigin). Omitted when there is none, so an older server sees
	// the frame it always saw.
	Origin *string `json:"origin,omitempty"`
	// Remote is the last remote check, or nil when nobody has asked for one. Never
	// filled by the periodic pass: it costs a network round trip per repository, so
	// it happens when a person presses the button and not on a timer.
	Remote *GitRemoteCheck `json:"remote"`
	// Tree and Blob answer a `fileTree` / `fileContent` request. Both are nil on
	// every other frame, and neither is ever filled by the periodic pass.
	Tree *GitTree `json:"tree"`
	Blob *GitBlob `json:"blob"`
}

// ---------------------------------------------------------------------------
// Terminal
// ---------------------------------------------------------------------------

// TerminalTarget is what a terminal attaches to.
type TerminalTarget struct {
	TmuxID    *string      `json:"tmuxId,omitempty"`
	Backend   *string      `json:"backend,omitempty"`
	SessionID *string      `json:"sessionId,omitempty"`
	Intent    *string      `json:"intent,omitempty"`
	Kind      TerminalKind `json:"kind"`
	// Session is the session name for Kind == TerminalSession; ignored for a shell.
	//
	// ⚠ THE PATTERN ON THIS FIELD IS A SECURITY CONTROL, NOT A TIDINESS RULE.
	// The value is interpolated into `tmux new -A -s <name>`, so the narrow class
	// (letters, digits, `_`, `-`, 1..32) is what stops a space splitting one
	// argument into two, a `;` starting a second command, `$(…)` substituting
	// before the outer command even runs, and `../` walking out of the state
	// directory. Widening it needs a different mechanism, not a longer class.
	//
	// It is also the second of the two genuine optionals: absent means absent,
	// hence the pointer and the only other `omitempty` in this package.
	Session *string `json:"session,omitempty"`
	Cols    int     `json:"cols"`
	Rows    int     `json:"rows"`
	// Passive marks a viewer no person sits at (a tool typing through a pane). It
	// never becomes the session's size owner and never changes the session's size.
	Passive *bool `json:"passive,omitempty"`
}

// ---------------------------------------------------------------------------
// Handshake, configuration and remote update
// ---------------------------------------------------------------------------

// AgentUpdateAbility says whether this host can be updated FROM the dashboard,
// and by what.
//
// A remote update ends with the agent replacing its own binary and exiting;
// something else has to start it again. Under systemd (`Restart=always`) or
// launchd (`KeepAlive`) that is free and needs no privileges. With no service
// manager — run from a terminal, or installed with `--no-service` — exiting is a
// hole the agent never climbs out of, so the server must know NOT to offer the
// button.
//
// WHY A NEW OBJECT AND NOT AN AgentCapability MEMBER: an unknown FIELD is
// stripped, an unknown ENUM VALUE is fatal. Growing this independently of old
// servers is only possible outside the enum.
type AgentUpdateAbility struct {
	CanRestart  bool        `json:"canRestart"`
	RestartMode RestartMode `json:"restartMode"`
}

// AgentConnectorAbility is a growable feature object. It stays outside the closed
// capability enum so an older server can ignore a newer connector safely.
type AgentConnectorAbility struct {
	Cloudflared bool `json:"cloudflared"`
}

// AgentCommandAbility is what this agent can do with a command beyond exec itself.
// Outside the closed capability enum for the same reason as AgentUpdateAbility.
type AgentCommandAbility struct {
	// ExecOutput says the agent takes exec.stream and sends ExecOutput.
	ExecOutput bool `json:"execOutput"`
	// Jobs says the agent takes jobStart, jobStop and jobCheck.
	Jobs bool `json:"jobs"`
}

// AgentHello is the first frame on every connection.
type AgentHello struct {
	DistributionID *string `json:"distributionId,omitempty"`
	Conversation   *bool   `json:"conversation,omitempty"`
	// BootID is this host's current boot identity; empty (omitted) where the
	// platform has none or it could not be read.
	BootID          *string              `json:"bootId,omitempty"`
	Terminal        AgentTerminalAbility `json:"terminal"`
	ProtocolVersion int                  `json:"protocolVersion"`
	// AgentVersion is ⚠ FREE-FORM ON PURPOSE — do not tighten it to a SemVer
	// pattern. It is validated on the frame an ALREADY-INSTALLED agent sends: a
	// host reporting `0.1.0-dev+g1a2b3c` would fail the check, never reach the
	// registry, and disappear from the dashboard — and the fix for such a host is
	// the update button on the screen it just vanished from. Strictness belongs in
	// the reader (parse -> unknown), where being wrong costs a grey badge.
	AgentVersion string `json:"agentVersion"`
	Hostname     string `json:"hostname"`
	// Address is where this host can be reached, answered by the host ITSELF —
	// the server cannot work it out. What a server observes is the far end of the
	// socket and the agent dials OUT: measured on one deployment, one agent
	// arrives as `127.0.0.1` (same machine) and another as a container-bridge
	// address belonging to the reverse proxy. Neither is a way back. Empty is a
	// real answer and the contract defaults it, so an agent built before this
	// field simply reports nothing rather than failing `hello` and vanishing.
	Address      string            `json:"address"`
	OS           string            `json:"os"`
	Arch         string            `json:"arch"`
	Capabilities []AgentCapability `json:"capabilities"`
	// Update is absent from every agent built before remote update — the default says "no".
	Update     AgentUpdateAbility    `json:"update"`
	Connectors AgentConnectorAbility `json:"connectors"`
	Commands   AgentCommandAbility   `json:"commands"`
	// Credentials says which kinds of AgentCredentials items this agent keeps; nil
	// where it keeps none, as in every agent before them.
	Credentials *AgentCredentialAbility `json:"credentials,omitempty"`
	// AiClis says that this agent installs the CLIs of an AgentAiClis; nil where it
	// does not, as in every agent before them.
	AiClis *AgentAiCliAbility `json:"aiClis,omitempty"`
	// AIPrograms is the last look at the installed AI CLIs; omitted until the
	// first look has finished, and a heartbeat then carries it.
	AIPrograms *AiPrograms `json:"aiPrograms,omitempty"`
}

// AgentCredentialAbility is which kinds of credentials an agent keeps.
type AgentCredentialAbility struct {
	Env  bool `json:"env"`
	File bool `json:"file"`
	// Held is what the host holds before any list arrives on this connection. Empty holds
	// nothing, nil cannot say.
	Held *[]AgentCredentialHeld `json:"held,omitempty"`
}

// AgentCredentialHeld is one credential the host was given, and which value of it.
type AgentCredentialHeld struct {
	ID       string `json:"id"`
	Revision string `json:"revision"`
}

// AgentCredentials is every credential the host is to have: what the agent keeps and
// does not find here, it takes away.
type AgentCredentials struct {
	// SyncID names this delivery; the AgentCredentialState that answers carries it.
	SyncID string            `json:"syncId"`
	Items  []AgentCredential `json:"items"`
}

// CredentialKind is what a credential is given as.
type CredentialKind string

const (
	// CredentialEnv is an environment variable, Name.
	CredentialEnv CredentialKind = "env"
	// CredentialFile is a file: Path, or Name where there is none.
	CredentialFile CredentialKind = "file"
)

// AgentCredential is one credential. Path and Replace are set for CredentialFile alone.
type AgentCredential struct {
	ID string `json:"id"`
	// Revision names the value. Revisions have no order.
	Revision string         `json:"revision"`
	Kind     CredentialKind `json:"kind"`
	// Name is the variable's, or the file's in the agent's state folder where it has no Path.
	Name *string `json:"name,omitempty"`
	// Path is relative to the home of the agent's account.
	Path *string `json:"path,omitempty"`
	// Replace is whether a file there that is not pdmux's may be written over.
	Replace *bool `json:"replace,omitempty"`
	// Value is never logged, never an argument and never sent back.
	Value *string `json:"value,omitempty"`
	// Unreadable says that the server could not read the value: what the host has of
	// this credential stays.
	Unreadable *bool `json:"unreadable,omitempty"`
}

// AgentCredentialState is what became of each credential of an AgentCredentials, and
// of those taken away for it. It never carries a value.
type AgentCredentialState struct {
	SyncID string                     `json:"syncId"`
	Items  []AgentCredentialItemState `json:"items"`
}

// AgentCredentialItemState is what became of one credential. State and Code are open
// words.
type AgentCredentialItemState struct {
	ID       string  `json:"id"`
	Revision string  `json:"revision"`
	State    string  `json:"state"`
	Code     *string `json:"code,omitempty"`
}

// AgentAiCliAbility is whether an agent installs AI CLIs.
type AgentAiCliAbility struct {
	Install bool `json:"install"`
}

// AgentAiClis is every AI CLI the host is to have from pdmux: what pdmux put there and
// is not in it goes. The addresses and variable names in it are checked against the
// agent's own table before anything is fetched or written.
type AgentAiClis struct {
	// SyncID names this delivery; every AgentAiCliState that answers it carries it.
	SyncID string       `json:"syncId"`
	Items  []AgentAiCli `json:"items"`
}

// AgentAiCli is one CLI in exactly one version.
type AgentAiCli struct {
	ProgramID string `json:"programId"`
	Version   string `json:"version"`
	// Revision names this version with exactly these files. Revisions have no order.
	Revision string `json:"revision"`
	// Hold keeps what is there and fetches nothing.
	Hold *bool `json:"hold,omitempty"`
	// Command is the name a person types, and the launcher's.
	Command string `json:"command"`
	// Unpack is "none" where the file is the program, or "tar.gz". An open word.
	Unpack string `json:"unpack"`
	// Entry is the program below the unpacked folder, or the name to give the file.
	Entry string `json:"entry"`
	// Node is the least major version of the Node.js that has to be there to run Entry.
	Node     *int             `json:"node,omitempty"`
	Launcher AiCliLauncher    `json:"launcher"`
	Files    []AgentAiCliFile `json:"files"`
}

// AiCliLauncher is what the short program that starts the CLI adds.
type AiCliLauncher struct {
	// Args come before the caller's own.
	Args []string        `json:"args"`
	Env  []AiCliVariable `json:"env"`
}

// AiCliVariable has one of Value, which is always set, and File, the content of a file
// of pdmux's own whose path the variable gets unless it is set already.
type AiCliVariable struct {
	Name  string  `json:"name"`
	Value *string `json:"value,omitempty"`
	File  *string `json:"file,omitempty"`
}

// AgentAiCliFile is the CLI for one platform.
type AgentAiCliFile struct {
	// Platform is linux-x64, linux-x64-musl, linux-x64-baseline, darwin-arm64, ….
	Platform string `json:"platform"`
	URL      string `json:"url"`
	// Digest is sha256:<hex> or sha512:<hex> of the file as it was fetched.
	Digest string `json:"digest"`
	// Size is the bytes to fetch, and UnpackedSize the most it takes unpacked.
	Size         int64 `json:"size"`
	UnpackedSize int64 `json:"unpackedSize"`
}

// AgentAiCliState is how each CLI of an AgentAiClis stands, and each that is still being
// taken away for it: always all of them, once at once and again at every change.
type AgentAiCliState struct {
	SyncID string                `json:"syncId"`
	Items  []AgentAiCliItemState `json:"items"`
}

// AgentAiCliItemState is how one CLI stands. State and Code are open words.
type AgentAiCliItemState struct {
	ProgramID string `json:"programId"`
	Revision  string `json:"revision"`
	State     string `json:"state"`
	// Version is the one a session started now would use; nil where there is none.
	Version *string `json:"version,omitempty"`
	Code    *string `json:"code,omitempty"`
	// InUse is how many processes still run a version that waits to be removed.
	InUse *int `json:"inUse,omitempty"`
}

type AgentTerminalAbility struct {
	RenameSessions *bool `json:"renameSessions,omitempty"`
	// Dispatch says this agent takes dispatch frames; false when the host's owner
	// turned them off in the local config.
	Dispatch *bool `json:"dispatch,omitempty"`
	// StartClearsLine says a `start` empties the shell's line before it types.
	StartClearsLine *bool `json:"startClearsLine,omitempty"`
	// EndUntyped says this agent takes TerminalSessionControl.Untyped.
	EndUntyped     *bool `json:"endUntyped,omitempty"`
	NativeSessions bool  `json:"nativeSessions"`
	ScreenProtocol int   `json:"screenProtocol"`
}

// UpdateStatus is progress AND outcome of a remote update, in one type.
type UpdateStatus struct {
	// CommandID echoes AgentUpdate.CommandID, so a retry is recognisable as the same job.
	CommandID   string      `json:"commandId"`
	Phase       UpdatePhase `json:"phase"`
	ProgressPct *int        `json:"progressPct"`
	// CurrentVersion is what is running RIGHT NOW — authoritative, because the
	// stored row can be stale.
	CurrentVersion string  `json:"currentVersion"`
	TargetVersion  *string `json:"targetVersion"`
	// Code is a stable reason code (`SHA_MISMATCH`, `NOT_NEWER`, …) so a UI can group failures.
	Code    *string `json:"code"`
	Message string  `json:"message"`
	// ShellPanes and SessionPanes are sent with `accepted`, and are the reason the
	// confirmation dialog can talk in numbers: a restart terminates plain shells
	// and their children, while multiplexer sessions survive and re-attach.
	ShellPanes   int `json:"shellPanes"`
	SessionPanes int `json:"sessionPanes"`
}

// AgentServiceConfig is one port the server wants probed.
type AgentServiceConfig struct {
	ID    string    `json:"id"`
	Port  int       `json:"port"`
	Probe ProbeKind `json:"probe"`
	Path  string    `json:"path"`
}

// AgentCloudflaredConfig steers the dedicated Cloudflare connector on this host.
type AgentCloudflaredConfig struct {
	Enabled          bool   `json:"enabled"`
	Token            string `json:"token"`
	CheckIntervalSec int    `json:"checkIntervalSec"`
}

// AgentConfig is how the server steers an agent that is already installed:
// intervals, which repos to watch, which ports to probe — none of it requires
// touching the host again.
type AgentConfig struct {
	HeartbeatSec   int `json:"heartbeatSec"`
	GitIntervalSec int `json:"gitIntervalSec"`
	// GitRoots are roots to scan for checkouts (the agent also walks one level of submodules).
	GitRoots []string `json:"gitRoots"`
	GitLimit int      `json:"gitLimit"`
	// GitDetailBudget is the max NEW commit details per repo per pass — this is
	// what bounds a cold start.
	GitDetailBudget int                  `json:"gitDetailBudget"`
	Services        []AgentServiceConfig `json:"services"`
	UsageProviders  []string             `json:"usageProviders"`
	// UsageIntervalSec is how often to re-read provider usage; it is far more
	// expensive than a heartbeat.
	UsageIntervalSec int `json:"usageIntervalSec"`
	// ProbeTimeoutMs is the per-service probe timeout — a hung port must not delay
	// the whole heartbeat.
	ProbeTimeoutMs int `json:"probeTimeoutMs"`
	// StatusFileCap caps `git status` entries reported for one repo.
	StatusFileCap int `json:"statusFileCap"`
	// BodyMaxChars caps a stored commit message body.
	BodyMaxChars int `json:"bodyMaxChars"`
	// TerminalBufferBytes is terminal output the agent may buffer per pane before
	// it drops oldest bytes.
	TerminalBufferBytes int                    `json:"terminalBufferBytes"`
	Cloudflared         AgentCloudflaredConfig `json:"cloudflared"`
	// AIProfiles are AI profiles the server adds to the agent's own; one with a
	// built-in's id replaces it. A rule that does not compile disables that
	// profile alone (activity.Compile) and the rest of this frame still applies.
	AIProfiles []AiProfile `json:"aiProfiles"`
	// Hooks with Auto false stops the agent from installing AI CLI hooks by itself.
	// It is only ever a refusal: true turns on nothing the host or the account has off.
	Hooks *AgentHooksConfig `json:"hooks,omitempty"`
}

// AgentHooksConfig is the server's say over hooks the agent installs by itself.
type AgentHooksConfig struct {
	Auto bool `json:"auto"`
}

// AiProfile is how the agent recognises an AI CLI's process, reads its screen
// and starts it. The patterns are RE2; the built-ins are the same type, embedded
// from packages/protocol/schema/ai-profiles.json.
type AiProfile struct {
	ID         string           `json:"id"`
	Names      []string         `json:"names"`
	Commands   []string         `json:"commands"`
	ListModels []string         `json:"listModels"`
	Rules      []AiProfileRule  `json:"rules"`
	Prompt     *string          `json:"prompt,omitempty"`
	Model      *string          `json:"model,omitempty"`
	Launch     *AiProfileLaunch `json:"launch,omitempty"`
	// Box is the frame of the CLI's empty input box; absent means a text is typed
	// on `idle` alone.
	Box *AiProfileBox `json:"box,omitempty"`
	// Interrupt is the key that stops a turn; absent means escape.
	Interrupt *string `json:"interrupt,omitempty"`
	// BypassWarning is the warning the CLI shows the first time it starts in a
	// mode that asks before nothing; absent means the agent never answers it.
	BypassWarning *AiProfileDialog `json:"bypassWarning,omitempty"`
	// FolderTrust is the question the CLI asks the first time it starts in a
	// folder; its Text names the folder in a group called "path".
	FolderTrust *AiProfileDialog `json:"folderTrust,omitempty"`
	// Answers are the words of the rows of the dialogs an AI may answer during
	// a turn; absent means the agent answers none of them for an AI.
	Answers *AiProfileAnswers `json:"answers,omitempty"`
}

// AiProfileBox is the rows right above and right below the prompt's row of an
// empty input box.
type AiProfileBox struct {
	Top    string `json:"top"`
	Bottom string `json:"bottom"`
}

// AiProfileAnswers names dialog rows by their whole words, as read on the CLI
// version ReadOn.
type AiProfileAnswers struct {
	ReadOn          string   `json:"readOn"`
	Cursor          string   `json:"cursor"`
	Allow           []string `json:"allow"`
	FreeText        []string `json:"freeText"`
	PlanManual      []string `json:"planManual"`
	PlanRevise      []string `json:"planRevise"`
	PlanAuto        []string `json:"planAuto"`
	PlanAcceptEdits []string `json:"planAcceptEdits"`
	PlanBypass      []string `json:"planBypass"`
	Typing          []string `json:"typing"`
}

// DispatchAnswer is what an answer means (allow, refuse, choose, own, approve,
// revise); the agent finds the rows for it on the screen.
type DispatchAnswer struct {
	Act     string  `json:"act"`
	Label   *string `json:"label,omitempty"`
	Approve *string `json:"approve,omitempty"`
	// ResultFile, with allow only, is the result file the server told the CLI
	// to write for this step and attempt, as `~/<path>`: a Write of exactly
	// that file is allowed although it is outside the CLI's folder.
	ResultFile *string `json:"resultFile,omitempty"`
}

// AiProfileDialog is a dialog the agent may answer for a caller, matched whole:
// Footer is the last row with text, Options the rows above it top to bottom
// (the selected one starts with Cursor), and the rows above those up to the
// nearest Top row, joined with one space, must match Text.
type AiProfileDialog struct {
	Top     string   `json:"top"`
	Text    string   `json:"text"`
	Options []string `json:"options"`
	Accept  string   `json:"accept"`
	Cursor  string   `json:"cursor"`
	Footer  string   `json:"footer"`
	// Declares is what the folder-trust question says its folder declares, a
	// pattern for each word of FolderTrustDeclares searched for in the dialog's
	// text. It never accepts anything.
	Declares *AiProfileDeclares `json:"declares,omitempty"`
}

// AiProfileDeclares holds one pattern for each word of FolderTrustDeclares;
// an absent one is never reported.
type AiProfileDeclares struct {
	Settings *string `json:"settings,omitempty"`
	Hooks    *string `json:"hooks,omitempty"`
	Mcp      *string `json:"mcp,omitempty"`
}

// AiProfileRule maps a line of the screen to a state; the first match wins.
type AiProfileRule struct {
	State   string `json:"state"`
	Pattern string `json:"pattern"`
}

// AiProfileLaunch is how the agent starts the CLI; `{}` in an argument is the
// chosen value.
type AiProfileLaunch struct {
	Command      string                `json:"command"`
	Model        []string              `json:"model"`
	Effort       []string              `json:"effort"`
	Permission   []AiProfilePermission `json:"permission"`
	EnterDelayMs int                   `json:"enterDelayMs"`
	Paste        bool                  `json:"paste"`
}

// AiProfilePermission is the arguments one permission mode adds to a start.
type AiProfilePermission struct {
	Mode string   `json:"mode"`
	Args []string `json:"args"`
	// Shown is an RE2 pattern for a screen row that shows the CLI is in this mode.
	Shown *string `json:"shown,omitempty"`
}

// AgentUpdate is "replace yourself with this build".
//
// ⚠ THIS FRAME GRANTS NO NEW POWER, AND THAT IS A PROPERTY TO DEFEND, NOT A FACT
// TO ASSUME. A server that can open a PTY on a host can already run anything
// there, so remote update is a convenience over a capability it has. Two design
// choices are what keep it that way, and both must survive future edits:
//
//  1. ArtifactPath IS A PATH, NEVER A URL. The agent joins it onto the origin in
//     its own 0600 config — the one it authenticated to. Accepting an absolute
//     URL would turn one frame into "make every host in the fleet fetch
//     arbitrary bytes from an arbitrary host", using the fleet's egress
//     identity. That is a new capability (SSRF), not a convenience. If a CDN is
//     ever needed, it needs a HOST-side allow-list, so the host keeps the
//     decision.
//  2. THERE IS NO INSTALL-PATH FIELD, and none may be added. The agent swaps
//     os.Executable() and nothing else. A server-chosen destination is an
//     arbitrary-file-write primitive.
//
// SHA256 pins the bytes. Be honest about what that buys: the same server
// declares the hash and serves the bytes, so it defends against a corrupted or
// swapped static object — not against a compromised pdmux. Signature fields are
// deliberately absent rather than half-done; adding them later stays additive.
type AgentUpdate struct {
	// CommandID is an idempotency key. Re-sending the same id must not start a
	// second download.
	CommandID string `json:"commandId"`
	// Version is the SemVer of the target build. The agent refuses `<= own` unless Force.
	Version string `json:"version"`
	// ArtifactPath is a path under the agent's OWN server origin. See (1) above.
	//
	// The shape is pinned in the contract rather than only in the agent, so both
	// languages get it for free and a server bug is rejected at the boundary
	// instead of downloading: it must start with `/` (a bare `https://…` cannot
	// match, so no scheme), its second character may not be `/` (that is what
	// stops `//evil.example/x`, which is protocol-relative and would resolve
	// against ANOTHER HOST), and the class excludes `:`, `?`, `#`, `@` and
	// whitespace. Written without a lookahead on purpose: Go's RE2 has none, and a
	// pattern the two runtimes read differently is worse than a clumsier one.
	//
	// `..` still matches structurally; the agent rejects it separately. That is a
	// clarity rule, not a boundary — the request cannot leave our own origin either way.
	ArtifactPath string `json:"artifactPath"`
	// SHA256 is lower-case hex. This one IS pattern-checked, unlike AgentVersion:
	// a malformed hash is never a compatibility question, always a bug, and the
	// field is new enough that no deployed agent has an opinion about it.
	SHA256 string `json:"sha256"`
	// Bytes is the exact size; also the agent's read cap, so a truncated or
	// endless body stops.
	Bytes int64 `json:"bytes"`
	// OS and Arch are echoed so the agent can refuse a build for the wrong machine
	// before running it.
	OS   string `json:"os"`
	Arch string `json:"arch"`
	// Force permits a deliberate downgrade. Still fully gated by verify-then-commit.
	Force bool `json:"force"`
	// ProbationSec is how long the new binary has to complete a handshake before
	// it rolls itself back.
	ProbationSec int `json:"probationSec"`
}

// AgentExec is one command to run on this host, non-interactively.
//
// WHY IT IS NOT A TERMINAL: a PTY hands back the shell's prompt, its echo and
// ANSI, and no exit status. A caller that has to decide whether a build passed
// cannot do it from that stream. This frame gives up interactivity to get an
// answer.
//
// ⚠ COMMAND AND ARGS ARE SEPARATE, AND NO SHELL IS INVOLVED. A single string
// would have to reach `sh -c`, and then one unquoted argument runs a second
// command. `sys.Run` takes file + args, so metacharacters stay characters.
type AgentExec struct {
	// CommandID is the server's id for this run; the result echoes it.
	CommandID string `json:"commandId"`
	// Command is a binary name or an absolute path, resolved on this host.
	Command string   `json:"command"`
	Args    []string `json:"args"`
	// Cwd is null for the agent's own working directory. A pointer because the
	// empty string is a different statement ("run in the root of nothing") and the
	// two must not collapse into one another.
	Cwd *string `json:"cwd"`
	// TimeoutMs is bounded by the contract on both ends: unbounded is how one call
	// holds a slot forever.
	TimeoutMs int `json:"timeoutMs"`
	// Stdin is written to the command's standard input, which is then closed; nil
	// means no standard input. Never logged: it can carry a prompt.
	Stdin *string `json:"stdin,omitempty"`
	// Context is the workflow run the command is for; nil for a command no
	// workflow runs.
	Context *ExecContext `json:"context,omitempty"`
	// Stream asks for ExecOutput while the command runs. It changes nothing about
	// the result.
	Stream *bool `json:"stream,omitempty"`
}

// AgentJobStart is a command that outlives the connection and the agent. JobID is
// the server's: the same one again starts nothing. The other fields are AgentExec's.
type AgentJobStart struct {
	JobID   string   `json:"jobId"`
	Command string   `json:"command"`
	Args    []string `json:"args"`
	Cwd     *string  `json:"cwd"`
	// TimeoutMs is at most JobTimeoutMaxMs and has no default.
	TimeoutMs int `json:"timeoutMs"`
	// Stdin is never logged, never an argument and never left in a file.
	Stdin   *string      `json:"stdin,omitempty"`
	Context *ExecContext `json:"context,omitempty"`
	Stream  *bool        `json:"stream,omitempty"`
}

// ExecContext is the run, the workflow and the step a command belongs to, and
// which attempt of the step it is and why. The agent hands them to the command as
// five fixed variables (agent/exec_env.go).
type ExecContext struct {
	RunID      string `json:"runId"`
	WorkflowID string `json:"workflowId"`
	NodeID     string `json:"nodeId"`
	// Attempt counts from 1; nil from a server that does not say.
	Attempt *int `json:"attempt,omitempty"`
	// Cause is one of the contract's EXEC_CAUSES or a later server's word.
	Cause *string `json:"cause,omitempty"`
}

// AgentDispatch asks the agent to put work into a session or read its screen.
//
// ⚠ THE ONE PLACE THE AGENT TYPES INTO A TERMINAL ITSELF. It writes only while the
// session is still what it judged; otherwise it answers with a code and writes
// nothing (see the agent package's dispatch).
type AgentDispatch struct {
	CommandID string `json:"commandId"`
	// Backend is native or tmux; a native session is named by SessionID, a tmux
	// one by its id (`$3`), which a rename does not change.
	Backend   string  `json:"backend"`
	SessionID *string `json:"sessionId,omitempty"`
	TmuxID    *string `json:"tmuxId,omitempty"`
	// SessionCreatedAt is when the server last saw the session created, in
	// seconds (MuxSession.CreatedAt); nil compares nothing. A session created at
	// another time gets nothing typed and answers SESSION_MAY_BE_ANOTHER.
	SessionCreatedAt *int64  `json:"sessionCreatedAt,omitempty"`
	ExpectedProfile  *string `json:"expectedProfile,omitempty"`
	ExpectedCliID    *string `json:"expectedCliId,omitempty"`
	// Action is send, start, screen, keys or interrupt.
	Action string `json:"action"`
	Text   string `json:"text"`
	Submit bool   `json:"submit"`
	// Program is an AI profile id; Model and Effort are single shell words.
	Program        *string `json:"program,omitempty"`
	Model          *string `json:"model,omitempty"`
	Effort         *string `json:"effort,omitempty"`
	PermissionMode string  `json:"permissionMode"`
	// Keys are the key names `keys` presses, in order, before Text.
	Keys []string `json:"keys"`
	// AskID, for keys only, is the id of the ask the answer is for; the agent
	// refuses ASK_CHANGED and presses nothing when another ask is open.
	AskID *string `json:"askId,omitempty"`
	// Answer, for keys only, with AskID and no Keys, is an answer the agent
	// presses itself after reading the dialog's rows by their words.
	Answer    *DispatchAnswer `json:"answer,omitempty"`
	Cwd       *string         `json:"cwd,omitempty"`
	TimeoutMs int             `json:"timeoutMs"`
	// AcceptBypassWarning, on a start in a mode that asks before nothing, lets the
	// agent accept the CLI's own first-time warning about that mode when the
	// profile's BypassWarning matches the screen whole. Only a workflow whose owner
	// allowed that mode sets it.
	AcceptBypassWarning bool `json:"acceptBypassWarning"`
	// AcceptFolderTrust, under the same condition, lets the agent accept the CLI's
	// question about trusting the folder it starts in, when that folder is Cwd.
	AcceptFolderTrust bool `json:"acceptFolderTrust"`
	// NoteFolder, on a start, asks the agent to note the folder's state before it
	// types the command line, for a later check's scope "run" rules.
	NoteFolder bool `json:"noteFolder"`

	// JudgeStartQuestions, on a start in a dry run, has the agent judge the
	// folder-trust question and the bypass warning as a start with both
	// consents would, report what it would do, and press nothing.
	JudgeStartQuestions bool `json:"judgeStartQuestions"`

	// BusyOnly, on an interrupt, has the agent press the key only on a turn under
	// way: a CLI that asks something is NOT_READY and gets none.
	BusyOnly bool `json:"busyOnly"`
	// Inlet gives Text to the AI CLI by its own means, as a person's words, and
	// presses no key: INLET_LATER and INLET_GONE handed nothing over, INLET_UNSURE
	// may have and is never sent again. Only with action send; nil types as before.
	Inlet *bool `json:"inlet,omitempty"`
}

// DispatchResult is the outcome of one AgentDispatch: Code is "ok" or why
// nothing, or not everything, was done.
type DispatchResult struct {
	CommandID string       `json:"commandId"`
	Code      string       `json:"code"`
	Message   string       `json:"message"`
	Activity  *MuxActivity `json:"activity,omitempty"`
	Lines     []string     `json:"lines"`
	// BypassWarningAccepted says a start pressed accept on the CLI's bypass
	// warning, whatever came after it.
	BypassWarningAccepted bool `json:"bypassWarningAccepted"`
	// FolderTrustAccepted says a start pressed accept on the CLI's folder-trust
	// question, whatever came after it.
	FolderTrustAccepted bool `json:"folderTrustAccepted"`
	// FolderTrustDeclares is why a start did not answer the folder-trust
	// question, words from FolderTrustDeclares: what the question named and what
	// the agent found in the folder and its parents. Always beside
	// FolderTrustAccepted false; empty otherwise.
	FolderTrustDeclares []string `json:"folderTrustDeclares"`
	// FolderTrustWhy says why a start left the folder-trust question to a
	// person when FolderTrustDeclares does not: one of FolderTrustWhyHome,
	// FolderTrustWhyBelow, FolderTrustWhyShared, FolderTrustWhyUnlooked.
	FolderTrustWhy *string `json:"folderTrustWhy,omitempty"`
	// FolderTrustFolder is the folder a start judged for the folder-trust
	// question, every link resolved: the one it pressed accept for, or the one
	// it left to a person. Empty when it cannot be resolved or reported.
	FolderTrustFolder *string `json:"folderTrustFolder,omitempty"`
	// BypassWarningWouldAccept, with JudgeStartQuestions, says the CLI showed
	// its bypass warning and a start with the consent would have accepted it.
	BypassWarningWouldAccept *bool `json:"bypassWarningWouldAccept,omitempty"`
}

// The words of DispatchResult.FolderTrustWhy (FOLDER_TRUST_WHY).
const (
	// FolderTrustWhyHome: the folder is the home folder or a folder above it.
	FolderTrustWhyHome = "home"
	// FolderTrustWhyBelow: what FolderTrustDeclares names is only in a folder
	// below this one.
	FolderTrustWhyBelow = "below"
	// FolderTrustWhyShared: another user could change the folder or a folder
	// below it: it is not the agent user's, or others, or a group other than
	// that user's own primary group, may write in it.
	FolderTrustWhyShared = "shared"
	// FolderTrustWhyUnlooked: the look below the folder reached its bound,
	// could not read a folder, or met a link to a folder.
	FolderTrustWhyUnlooked = "unlooked"
)

// FolderTrustDeclares is the closed list of words a start's result may name in
// DispatchResult.FolderTrustDeclares, in order: project settings the CLI
// loads, hooks in them that run commands, and MCP servers
// (FOLDER_TRUST_DECLARES).
var FolderTrustDeclares = []string{"settings", "hooks", "mcp"}

// LocalSession is the session a local request comes from, as the agent found it
// from the calling process: a native session by SessionID, tmux by TmuxID.
type LocalSession struct {
	// The local lookup supplies this for a conversation, never the caller.
	CreatedAt int64   `json:"-"`
	Backend   string  `json:"backend"`
	SessionID *string `json:"sessionId,omitempty"`
	TmuxID    *string `json:"tmuxId,omitempty"`
}

// LocalClaimSet is the `claimSet` payload: what the session works on in a repository.
type LocalClaimSet struct {
	Repo   string   `json:"repo"`
	Issue  *string  `json:"issue,omitempty"`
	Branch *string  `json:"branch,omitempty"`
	Paths  []string `json:"paths"`
	Stage  string   `json:"stage"`
	TTLSec *int     `json:"ttlSec,omitempty"`
}

// LocalClaimCheck is the `claimCheck` payload; it writes nothing.
type LocalClaimCheck struct {
	Repo  string   `json:"repo"`
	Paths []string `json:"paths"`
}

// LocalClaimRelease is the `claimRelease` payload.
type LocalClaimRelease struct {
	Repo string `json:"repo"`
}

// LocalGrantCheck is the `grantCheck` payload: does this session's lease hold
// the grant now? It writes nothing.
type LocalGrantCheck struct {
	Grant string `json:"grant"`
}

// LocalNoteList is the `noteList` payload: this session's live notes, oldest
// first. Limit 0 asks for the unread count alone, with no note.
type LocalNoteList struct {
	UnreadOnly *bool `json:"unreadOnly,omitempty"`
	Limit      *int  `json:"limit,omitempty"`
}

// LocalNoteAck is the `noteAck` payload: mark these notes of this session read.
type LocalNoteAck struct {
	IDs []string `json:"ids"`
}

// LocalNoteTarget names who a note is for: a session (Backend with SessionID or
// TmuxID, on this host unless HostID names another), the session that holds
// ClaimID, or the session that sent NoteID, a note the asking session received (a
// reply). The server refuses a target that is more than one of the three, or none.
type LocalNoteTarget struct {
	Backend   *string `json:"backend,omitempty"`
	SessionID *string `json:"sessionId,omitempty"`
	TmuxID    *string `json:"tmuxId,omitempty"`
	HostID    *string `json:"hostId,omitempty"`
	ClaimID   *string `json:"claimId,omitempty"`
	NoteID    *string `json:"noteId,omitempty"`
}

// LocalNoteSent is the `noteSent` payload: what became of the notes this session
// sent? IDs names some; nil asks for the newest. It writes nothing.
type LocalNoteSent struct {
	IDs *[]string `json:"ids,omitempty"`
}

// LocalNoteTargets is the `noteTargets` payload: which sessions can this one leave
// a note for? Both filters are whole names; nil asks for all. It writes nothing.
type LocalNoteTargets struct {
	Name      *string `json:"name,omitempty"`
	HostLabel *string `json:"hostLabel,omitempty"`
}

// LocalNoteSend is the `noteSend` payload: leave a note for another session.
type LocalNoteSend struct {
	To   LocalNoteTarget `json:"to"`
	Text string          `json:"text"`
}

// LocalConversation is metadata for a probe, plus the granted id and text for an append.
type LocalConversation struct {
	Provider       string  `json:"provider"`
	ConversationID *string `json:"conversationId,omitempty"`
	CreatedAt      *int64  `json:"createdAt,omitempty"`
	EventID        string  `json:"eventId"`
	Role           string  `json:"role"`
	ID             *string `json:"id,omitempty"`
	Text           *string `json:"text,omitempty"`
}

type LocalConversationResult struct {
	ID string `json:"id"`
}

// AgentLocalRequest is one question from a session on this host. Op selects the
// payload of the same name; Session is the agent's finding, never the caller's word.
type AgentLocalRequest struct {
	Conversation *LocalConversation `json:"conversation,omitempty"`
	RequestID    string             `json:"requestId"`
	Op           string             `json:"op"`
	Session      LocalSession       `json:"session"`
	ClaimSet     *LocalClaimSet     `json:"claimSet,omitempty"`
	ClaimCheck   *LocalClaimCheck   `json:"claimCheck,omitempty"`
	ClaimRelease *LocalClaimRelease `json:"claimRelease,omitempty"`
	GrantCheck   *LocalGrantCheck   `json:"grantCheck,omitempty"`
	NoteList     *LocalNoteList     `json:"noteList,omitempty"`
	NoteAck      *LocalNoteAck      `json:"noteAck,omitempty"`
	NoteSend     *LocalNoteSend     `json:"noteSend,omitempty"`
	NoteTargets  *LocalNoteTargets  `json:"noteTargets,omitempty"`
	NoteSent     *LocalNoteSent     `json:"noteSent,omitempty"`
}

// LocalClaim is a claim as the session's own answer carries it.
type LocalClaim struct {
	ID        string   `json:"id"`
	Repo      string   `json:"repo"`
	Issue     *string  `json:"issue"`
	Branch    *string  `json:"branch"`
	Paths     []string `json:"paths"`
	Stage     string   `json:"stage"`
	Revision  int      `json:"revision"`
	ExpiresAt string   `json:"expiresAt"`
}

// LocalClaimPair is two patterns that can name the same file.
type LocalClaimPair struct {
	Mine   string `json:"mine"`
	Theirs string `json:"theirs"`
}

// LocalClaimOverlap is another session's claim that overlaps.
type LocalClaimOverlap struct {
	ClaimID   string           `json:"claimId"`
	Issue     *string          `json:"issue"`
	Branch    *string          `json:"branch"`
	Stage     string           `json:"stage"`
	Owner     string           `json:"owner"`
	HostLabel *string          `json:"hostLabel"`
	Pairs     []LocalClaimPair `json:"pairs"`
	Truncated bool             `json:"truncated"`
}

// LocalClaimSetResult answers `claimSet`.
type LocalClaimSetResult struct {
	Claim        LocalClaim          `json:"claim"`
	Overlaps     []LocalClaimOverlap `json:"overlaps"`
	MoreOverlaps int                 `json:"moreOverlaps"`
	Created      bool                `json:"created"`
	Changed      bool                `json:"changed"`
}

// LocalClaimCheckResult answers `claimCheck`.
type LocalClaimCheckResult struct {
	Overlaps     []LocalClaimOverlap `json:"overlaps"`
	MoreOverlaps int                 `json:"moreOverlaps"`
}

// LocalClaimReleaseResult answers `claimRelease`.
type LocalClaimReleaseResult struct {
	Claim LocalClaim `json:"claim"`
}

// LocalGrantCheckResult answers `grantCheck` at the moment of asking.
type LocalGrantCheckResult struct {
	Held bool `json:"held"`
}

// LocalNoteFrom is who left a note, as the server knows it: Kind is session,
// run, person or pdmux (an open string).
type LocalNoteFrom struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}

// LocalNote is one note as its session reads it. ⚠ Text is untrusted: whoever
// prints it strips control characters and says it is not an instruction.
type LocalNote struct {
	ID        string        `json:"id"`
	From      LocalNoteFrom `json:"from"`
	Kind      string        `json:"kind"`
	Text      string        `json:"text"`
	CreatedAt string        `json:"createdAt"`
}

// LocalNoteListResult answers `noteList`: the notes, the session's unread count,
// and how many notes the filter matched beyond Notes. NewestAt is when the newest
// unread note arrived (ISO-8601), what the hook compares; nil with none unread and
// from a server before 0.27.0.
type LocalNoteListResult struct {
	Notes    []LocalNote `json:"notes"`
	Unread   int         `json:"unread"`
	More     int         `json:"more"`
	NewestAt *string     `json:"newestAt,omitempty"`
	// MayWake says whether notes may wake the session that asked; nil, from an
	// older server, is not a yes.
	MayWake *bool `json:"mayWake,omitempty"`
}

// LocalNoteAckResult answers `noteAck` with how many notes it marked.
type LocalNoteAckResult struct {
	Marked int `json:"marked"`
}

// LocalNoteReceiver is the session a note went to, as the server saw it when it
// took the note: a snapshot, not a promise. State is nil when nothing there reports
// one; Told says the program there hears of notes without looking for them. Wakes says
// that pdmux asks a resting session there to read them; nil from a server that does not
// say.
type LocalNoteReceiver struct {
	Name      string  `json:"name"`
	HostLabel string  `json:"hostLabel"`
	State     *string `json:"state,omitempty"`
	Connected bool    `json:"connected"`
	Told      bool    `json:"told"`
	Wakes     *bool   `json:"wakes,omitempty"`
}

// LocalNoteSendResult answers `noteSend` with the new note's id. Receiver is nil
// from a server before 0.27.0.
type LocalNoteSendResult struct {
	ID       string             `json:"id"`
	Receiver *LocalNoteReceiver `json:"receiver,omitempty"`
}

// LocalNoteFate is what became of one note this session sent: waiting, read,
// marked, ended, expired or replaced (an open string). At is when, nil while it waits.
type LocalNoteFate struct {
	ID        string  `json:"id"`
	ToName    string  `json:"toName"`
	ToHost    string  `json:"toHost"`
	CreatedAt string  `json:"createdAt"`
	Fate      string  `json:"fate"`
	At        *string `json:"at,omitempty"`
	// WakeFailed: pdmux's last try to wake the session of a note that waits did not succeed.
	WakeFailed *LocalNoteFateWakeFailed `json:"wakeFailed,omitempty"`
}

// LocalNoteFateWakeFailed is that try: when, its code, and whether the sentence may stand in
// the session's input box, typed and not submitted.
type LocalNoteFateWakeFailed struct {
	At    string `json:"at"`
	Code  string `json:"code"`
	Typed bool   `json:"typed"`
}

// LocalNoteSentResult answers `noteSent`, newest first; More counts the rest. An
// empty list is an answer: this session sent none.
type LocalNoteSentResult struct {
	Notes []LocalNoteFate `json:"notes"`
	More  int             `json:"more"`
}

// LocalNoteTargetEntry is one session a note can be left for. Session and HostID
// are the address; two sessions can have one Name. Self is the asking session.
type LocalNoteTargetEntry struct {
	Name      string       `json:"name"`
	HostLabel string       `json:"hostLabel"`
	HostID    string       `json:"hostId"`
	Session   LocalSession `json:"session"`
	Self      bool         `json:"self"`
}

// LocalNoteTargetsResult answers `noteTargets`; More counts the sessions the filter
// matched beyond Targets. An empty list is an answer: no such session.
type LocalNoteTargetsResult struct {
	Targets []LocalNoteTargetEntry `json:"targets"`
	More    int                    `json:"more"`
}

// AgentLocalResult is the server's answer to one AgentLocalRequest: Code is "ok"
// or why not, an open string; only an "ok" carries the payload of its Op.
type AgentLocalResult struct {
	Conversation *LocalConversationResult `json:"conversation,omitempty"`
	RequestID    string                   `json:"requestId"`
	Op           string                   `json:"op"`
	Code         string                   `json:"code"`
	Message      string                   `json:"message"`
	ClaimSet     *LocalClaimSetResult     `json:"claimSet,omitempty"`
	ClaimCheck   *LocalClaimCheckResult   `json:"claimCheck,omitempty"`
	ClaimRelease *LocalClaimReleaseResult `json:"claimRelease,omitempty"`
	GrantCheck   *LocalGrantCheckResult   `json:"grantCheck,omitempty"`
	NoteList     *LocalNoteListResult     `json:"noteList,omitempty"`
	NoteAck      *LocalNoteAckResult      `json:"noteAck,omitempty"`
	NoteSend     *LocalNoteSendResult     `json:"noteSend,omitempty"`
	NoteTargets  *LocalNoteTargetsResult  `json:"noteTargets,omitempty"`
	NoteSent     *LocalNoteSentResult     `json:"noteSent,omitempty"`
}

// SessionCheckInput is one condition on a tool call's input: the field's value,
// as text, matches Pattern.
type SessionCheckInput struct {
	Field   string `json:"field"`
	Pattern string `json:"pattern"`
}

// SessionCheckRule is one rule of a SessionCheck. Kind says which fields it
// reads: ran (Tool, Command, AtLeast, AfterLastChange), didNot (Tool,
// Command) or git (Test and the fields that test names).
type SessionCheckRule struct {
	ID      string  `json:"id"`
	Kind    string  `json:"kind"`
	Tool    *string `json:"tool,omitempty"`
	Command *string `json:"command,omitempty"`
	// Input, on a ran or didNot rule of a tool other than Bash: the conditions a
	// call's input meets, all of them, for the call to count.
	Input           *[]SessionCheckInput `json:"input,omitempty"`
	AtLeast         *int                 `json:"atLeast,omitempty"`
	AfterLastChange *bool                `json:"afterLastChange,omitempty"`
	Test            *string              `json:"test,omitempty"`
	Pattern         *string              `json:"pattern,omitempty"`
	Base            *string              `json:"base,omitempty"`
	Min             *int                 `json:"min,omitempty"`
	Max             *int                 `json:"max,omitempty"`
	Remote          *string              `json:"remote,omitempty"`
	Branch          *string              `json:"branch,omitempty"`
	Exists          *bool                `json:"exists,omitempty"`
	// Scope, on a clean rule: "run" looks only at what changed since the note
	// SessionCheck.StartNote names; nil or "folder" is the whole folder.
	Scope *string `json:"scope,omitempty"`
}

// SessionCheck asks what a session did: the tool calls its CLI's hook recorded
// since the dispatch Since, and git measured in its working folder.
type SessionCheck struct {
	CommandID string  `json:"commandId"`
	Backend   string  `json:"backend"`
	SessionID *string `json:"sessionId,omitempty"`
	TmuxID    *string `json:"tmuxId,omitempty"`
	Since     *string `json:"since,omitempty"`
	// StartNote is the start dispatch whose folder note the scope "run" rules
	// compare with.
	StartNote *string            `json:"startNote,omitempty"`
	Rules     []SessionCheckRule `json:"rules"`
	TimeoutMs int                `json:"timeoutMs"`
}

// SessionCheckVerdict is one rule's answer: a reason code and a count, never
// anything the record holds.
type SessionCheckVerdict struct {
	ID     string `json:"id"`
	Passed bool   `json:"passed"`
	Reason string `json:"reason"`
	Count  *int   `json:"count,omitempty"`
	// Own is, for a clean rule with scope "run", the commits the run made
	// itself as the HEAD reflog of its own worktree records them; nil when the host cannot vouch
	// that nothing of the run is put aside or undecided.
	Own *int `json:"own,omitempty"`
}

// SessionCheckResult is the outcome of one SessionCheck: Code is "ok" with a
// verdict per rule, or why nothing was checked.
type SessionCheckResult struct {
	CommandID string                `json:"commandId"`
	Code      string                `json:"code"`
	Message   string                `json:"message"`
	Verdicts  []SessionCheckVerdict `json:"verdicts"`
}

// ExecResult is the outcome of one AgentExec.
//
// ExitCode carries sys.Run's own convention through rather than translating it:
// -1 means killed or never started. TimedOut separates "we stopped it" from "it
// failed", and Code carries a stable reason when the command never ran at all.
type ExecResult struct {
	CommandID string `json:"commandId"`
	ExitCode  int    `json:"exitCode"`
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr"`
	// Truncated says either stream hit ExecOutputMax and was cut, so a reader is
	// never left wondering whether the output really stopped mid-line.
	Truncated bool `json:"truncated"`
	TimedOut  bool `json:"timedOut"`
	// Code is null when the command actually ran; a string when the agent refused
	// before running (COMMAND_NOT_FOUND). A pointer because null is load-bearing —
	// an empty string would claim there was a reason and that it was blank.
	Code    *string `json:"code"`
	Message string  `json:"message"`
}

// ExecOutput is what a command or a job printed since the last one of these.
//
// ⚠ TO LOOK AT, NOT TO DECIDE BY: text can be missing (the cut flags) and frames
// can be lost with their connection. The result is the record.
type ExecOutput struct {
	// CommandID is the exec's command id or the job's id.
	CommandID string `json:"commandId"`
	// Seq counts from 0; 0 begins again (a job whose agent restarted).
	Seq       int    `json:"seq"`
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr"`
	StdoutCut bool   `json:"stdoutCut"`
	StderrCut bool   `json:"stderrCut"`
}

// JobState is where a job is.
type JobState string

const (
	JobRunning JobState = "running"
	// JobExited ended by itself, or at its time limit (TimedOut).
	JobExited JobState = "exited"
	// JobStopped ended because a jobStop asked.
	JobStopped JobState = "stopped"
	// JobLost ran, and how it ended cannot be known. Not a failure of the command.
	JobLost JobState = "lost"
	// JobUnknown: no such job here. With a Code, a jobStart that started nothing.
	JobUnknown JobState = "unknown"
)

// AgentJobState reports one job. The pointers are null where the thing is not known
// or has not happened; 0 would claim a clean exit, or 1970.
type AgentJobState struct {
	JobID string   `json:"jobId"`
	State JobState `json:"state"`
	// ExitCode is -1 when a signal ended the job.
	ExitCode  *int   `json:"exitCode"`
	StartedAt *int64 `json:"startedAt"`
	EndedAt   *int64 `json:"endedAt"`
	TimedOut  bool   `json:"timedOut"`
	// Stdout and Stderr are empty while the job runs.
	Stdout    string  `json:"stdout"`
	Stderr    string  `json:"stderr"`
	Truncated bool    `json:"truncated"`
	Code      *string `json:"code"`
	Message   string  `json:"message"`
}
