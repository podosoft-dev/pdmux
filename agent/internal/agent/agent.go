// Package agent is the daemon: one connection, two timers, and whatever the
// server asks for.
//
// The agent ships with defaults but is STEERED BY THE SERVER — intervals, git
// roots, service probes and usage providers all arrive in `welcome`/`config`.
// That is what makes a host reconfigurable from the dashboard: changing what a
// machine reports must never mean logging into it again.
//
// Ported from apps/agent/src/agent.ts. The rules are the same; three things are
// shaped differently because Go is not an event loop:
//
//   - EVERY PASS RUNS ON ITS OWN GOROUTINE. Node dispatched frames on the same
//     loop that read the socket, so it could `await` a collector inside a frame
//     handler for free. Here the goroutine that dispatches IS the read loop, and
//     the read loop is the keepalive — it is what answers the server's ping
//     within the 30-second sweep. A git pass run inline would cost the socket.
//   - THE STATE THE PASSES SHARE IS LOCKED. `config`, the discovered repo list
//     and the host id are written by the dispatching goroutine and read by two
//     collectors running elsewhere.
//   - A PASS THAT PANICS IS CAUGHT. The TypeScript's try/catch lost one pass; an
//     unrecovered panic in a goroutine takes the whole daemon down with it.
package agent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/aicli"
	"github.com/podosoft-dev/pdmux/agent/internal/check"
	"github.com/podosoft-dev/pdmux/agent/internal/cloudflared"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/credential"
	"github.com/podosoft-dev/pdmux/agent/internal/fs"
	"github.com/podosoft-dev/pdmux/agent/internal/git"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/net"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sample"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
	"github.com/podosoft-dev/pdmux/agent/internal/usage"
)

// DefaultVersion is what an unversioned build reports.
//
// It is a PRERELEASE OF the floor (protocol.MinSupportedAgent is `0.1.0-0`)
// rather than something like `0.0.0-dev`: a prerelease sorts below its release,
// so a bare `0.0.0` build would be under the floor and every developer's own
// machine would wear a red `incompatible` badge. A release passes the real
// version in through Options.
const DefaultVersion = "0.1.0-dev"

// Repos are batched by size so one `repos` frame cannot become a megabyte.
const (
	repoFrameMaxBytes = 512 * 1024
	repoFrameMaxCount = 8
)

// slowPass is when a collector's wall time is worth a line.
//
// Two seconds is above every healthy pass — the heartbeat's collectors are
// bounded by their own timeouts (a 4s `tmux list-sessions`, a 2s service probe)
// and the git pass is a few hundred milliseconds on a normal checkout — while
// still being far below the intervals themselves (5s, 60s, 120s), so a pass that
// trips this is one that ate a meaningful share of its own period.
const slowPass = 2 * time.Second

// transportStatsInterval is how often the socket's behaviour is summarised.
//
// Thirty seconds is short enough that a person who says "it is slow right now"
// has at least one line covering the moment, and long enough that an idle fleet
// costs two lines a minute in journald. It is deliberately NOT tunable from the
// server: this is the measurement used to decide whether the server is the
// problem, and a knob the suspect controls is not a measurement.
const transportStatsInterval = 30 * time.Second

// Which level a summary line is written at.
//
// ⚠ MEASURED: AT INFO ON EVERY TICK, THIS LINE WAS 75% OF THE AGENT'S JOURNAL —
// ~120 of ~160 lines an hour, on every connected host, forever. The "say nothing
// when idle" guard never engaged because the heartbeat itself writes a frame
// every five seconds, so no connected host is ever idle by that test. journald
// caps total size either way; the cost was retention — thousands of lines of
// "still healthy" pushing out the history that gets read during an incident.
//
// So the summary is written at DEBUG while it says what the baseline already
// says, and at INFO when it says something else — the bar sits well above the
// measured healthy figures (p95 0–3 ms, max 0–5 ms) and well below the one-shot
// warning thresholds, so the interesting minute is on the record before the
// warnings would fire. One INFO an hour goes out regardless: a journal where
// the line is absent must mean "nothing noteworthy", never "who knows".
const (
	statsNoteworthyP95Ms  = 10
	statsNoteworthyMaxMs  = 50
	statsInfoAtLeastEvery = time.Hour
)

// statsWorthInfo is the level decision, kept pure so the spec can state it
// without running the timer loop.
func statsWorthInfo(writes, locks sample.Summary, sinceLastInfo time.Duration) bool {
	if sinceLastInfo >= statsInfoAtLeastEvery {
		return true
	}
	return writes.P95.Milliseconds() >= statsNoteworthyP95Ms ||
		writes.Max.Milliseconds() >= statsNoteworthyMaxMs ||
		locks.P95.Milliseconds() >= statsNoteworthyP95Ms ||
		locks.Max.Milliseconds() >= statsNoteworthyMaxMs
}

// Field caps the contract states on `hello`. Truncating here rather than sending
// an over-long value is deliberate: a host with a 300-character hostname must
// still appear on the dashboard.
const (
	maxHostname = 255
	maxVersion  = 32
)

// Options configure an Agent. Everything below the URL and token has a working
// default; the seams exist so a spec can describe a whole host without owning
// one.
type Options struct {
	NativeSessions *nativeSession.Client
	// URL is the wss:// endpoint, already normalised by internal/config.
	URL string
	// Token authenticates the upgrade. Register it as a logger secret before
	// building the agent.
	Token string
	// Logger records connection and pass events; nil silences the package.
	Logger *log.Logger
	// Hostname overrides what this host calls itself — a container reports its
	// container id otherwise. Empty asks the OS.
	Hostname string
	// Version is reported in `hello` and in every `updateStatus`. Empty is
	// DefaultVersion; a release build passes the linker's value.
	Version string

	// UpdateAbility answers "could this host start itself again after replacing
	// its binary". nil is NoUpdateAbility, which says no.
	UpdateAbility func() protocol.AgentUpdateAbility
	// Update handles the `update` frame. nil declines every update with
	// `NOT_SUPPORTED` — see update.go.
	Update UpdateHandler
	// Diagnostics are entries another part of the process has for the host page; nil is none.
	Diagnostics func() []protocol.AgentDiagnostic
	// OnSessionEnd sees how every connection ended (internal/net.End). Only the
	// desktop's server link sets it, to notice the one refusal that removes it.
	OnSessionEnd func(end net.End)

	// HeartbeatDeps replaces the host collectors, so a pass needs no real host.
	// The diagnostics view is always the agent's own regardless.
	HeartbeatDeps *collect.Deps
	// LedgerStore is where the acked-detail ledger is kept; nil resolves the
	// state directory from the environment.
	LedgerStore git.Store
	// LinkStore records whether this agent was ever accepted, and why not since,
	// for `pdmux-agent instances` to read offline. nil resolves the same state
	// directory the ledger uses.
	LinkStore *state.LinkStore
	// TmuxServerFile is where the tmux server the last heartbeat carried is kept
	// across restarts (tmux_server.go). Empty puts it in the state directory when
	// the agent resolves that directory itself (no injected LedgerStore or
	// LinkStore), and keeps it in memory otherwise: a spec must never write a
	// live agent's state.
	TmuxServerFile string
	// RunNoteDir is where a run's folder notes are kept (internal/check/note.go).
	// "" is <state>/run-notes under the same condition as TmuxServerFile, and no
	// notes otherwise.
	RunNoteDir string
	// JobsDir is where detached jobs are kept (internal/jobs). "" is <state>/jobs under the
	// same condition as TmuxServerFile, and this host takes no jobs otherwise.
	JobsDir string
	// CredentialsDir is where it is written down which credential files this agent wrote
	// (internal/credential). "" is <state>/credentials under the same condition as
	// TmuxServerFile, and this host takes no such files otherwise.
	CredentialsDir string
	// AiCliDir is where the AI CLIs are that the server has this agent install
	// (internal/aicli). "" is the account's own folder under the same condition as
	// CredentialsDir's; without one the agent installs none.
	AiCliDir string
	// CredentialsWait replaces credential.FirstWait when it is not 0.
	CredentialsWait time.Duration
	// SpawnPTY replaces the real pty, so the terminal path needs no shell.
	SpawnPTY func(spec term.Spec) (term.Process, error)
	// Cloudflared replaces the managed connector in specs. nil builds the live manager.
	Cloudflared *cloudflared.Manager
	// Activity judges what each session is doing for the heartbeat. nil sends
	// sessions without activity, which is what a spec with fake sessions wants:
	// judging them would read the real host's processes and tmux.
	Activity *activity.Observer
	// DispatchOff refuses dispatch frames: the host's own config said so.
	DispatchOff bool
	// ConfigPath is the config file this run read. The file viewer refuses it, and
	// the state folder, because the agent's token lives there.
	ConfigPath string
	// TempFilesOff stops resolving and reading files under the system temporary
	// folder: the host's own config said so.
	TempFilesOff bool
	// Programs looks for the installed AI CLIs (activity.FindInstalled). nil
	// reports none — the key stays out of hello and heartbeat — which is what a
	// spec wants: a look runs the real host's login shell.
	Programs func(context.Context) protocol.AiPrograms
	// ProgramsInterval is how often Programs runs again; zero is
	// DefaultProgramsInterval.
	ProgramsInterval time.Duration
	// Hooks reads whether each AI CLI has pdmux's hooks (cli.HookReporter.Look);
	// HooksStamp is a cheap string that changes when a settings file does. nil
	// Hooks reports nothing, which is what a spec wants: a reading runs the real
	// host's CLIs. HooksPoll and HooksInterval default to DefaultHooksPoll and
	// DefaultHooksInterval.
	Hooks      func(context.Context, *protocol.AiPrograms) protocol.HookState
	HooksStamp func() string
	// HooksUnheard names the CLIs whose installed hooks reach no session
	// (activity.Observer.Unheard); nil asks Activity.
	HooksUnheard func() []string
	// InstallHooks puts the agent's own hooks in place or takes them out
	// (cli.HookReporter.Install); refused is the server's "no". nil installs none.
	InstallHooks  func(ctx context.Context, programs *protocol.AiPrograms, refused bool)
	HooksPoll     time.Duration
	HooksInterval time.Duration
	// LoginPath reads the PATH of the service account's login shell, once, when Run
	// starts; `host.exec` children then resolve and run with it. nil, or an empty
	// answer, leaves commands exactly as they were: the service's own PATH.
	LoginPath func(context.Context) string

	// LocalSocket is where programs on this host ask the server something as the
	// session they run in (internal/local, `pdmux-agent claim`); "" opens none.
	LocalSocket string
	// LocalSessions finds the session a calling process runs in; nil reads this
	// host's processes, the agent's tmux server and the native sessions.
	LocalSessions func(ctx context.Context, pid int) (session protocol.LocalSession, ok, sure bool)
	// LocalAnswerWait bounds the wait for the server's answer; zero is localAnswerWait.
	LocalAnswerWait time.Duration
}

// Agent owns the one connection and everything that reports over it.
type Agent struct {
	nativeProtocol atomic.Int32
	client         *net.Client
	terminals      *term.Manager
	ledger         *git.DetailLedger
	store          git.Store
	links          *state.LinkStore
	// serverURL is what this agent dials, recorded in the breadcrumb so a stray
	// agent can be traced back to the dashboard it belongs to without opening its
	// 0600 config file.
	serverURL   string
	usage       *usage.CachedCollector
	diagnostics *collect.DiagnosticsCollector
	deps        collect.Deps
	logger      *log.Logger
	version     string
	update      UpdateHandler
	cloudflared *cloudflared.Manager

	// The timer loops read these; applyConfig writes them. Buffered so a `config`
	// frame never waits on a collector — see retune.
	heartbeatReset chan time.Duration
	// early sends a heartbeat soon after a hook reports a session's state moved;
	// activityHookDir is where those reports land ("" watches nothing).
	early           earlyBeats
	activityHookDir string
	gitReset        chan time.Duration

	// A pass in flight refuses a second one. `collect` is an on-demand request
	// from the server and lands on top of whatever the timer is already doing.
	heartbeatRunning atomic.Bool
	// codexDue is set by a welcome until a heartbeat has reached that server; codexWake then
	// has the Codex queue look at once (codex_queue.go).
	codexDue   atomic.Bool
	codexWake  chan struct{}
	gitRunning atomic.Bool
	// execSlots bounds concurrent commands; see exec.go for why this is a
	// semaphore rather than the single flag the other passes use.
	execSlots chan struct{}
	// execPath is the login PATH exec children get; execPathReady closes once
	// it is read (or known to be absent). See exec.go.
	loginPathFn   func(context.Context) string
	execPath      string
	execPathReady chan struct{}
	// jobs are the commands that outlive this process; see jobs.go.
	jobs *hostJobs
	// credentials is what the server gave this host to sign in with (internal/credential).
	credentials *credential.Keeper
	// aiClis are the AI CLIs the server has this agent install (internal/aicli).
	aiClis *aicli.Keeper
	// lookAgain asks for a look at the installed programs before it is due.
	lookAgain chan struct{}
	// dispatch* run `dispatch` frames; see dispatch.go.
	dispatchSlots chan struct{}
	dispatchLocks sessionLocks
	// dispatched are the sessions a dispatch named lately: a typed key there
	// asks for an early heartbeat (typedKey).
	dispatched dispatchedSessions
	// looking: a look lookSoon asked for is pending (answer.go).
	looking atomic.Bool
	// lookAt reads the sessions a run holds for lookSoon; nil is
	// lookAtSessions (tests replace it).
	lookAt      func(context.Context, *activity.Observer, []string, time.Time)
	dispatchOff bool
	// notes keeps the folder notes a run's first start or prompt takes, for its
	// session checks (internal/check/note.go); Dir "" keeps none.
	notes check.NoteStore
	// checkSlots bounds `sessionCheck` frames run at once; see check.go.
	checkSlots chan struct{}
	// temp is read-only access to the agent user's own files under the temporary folder; nil when off or unavailable.
	temp         *fs.Temp
	activity     *activity.Observer
	nativeClient *nativeSession.Client
	// notices wait here for a heartbeat (notices.go); noticeReader reads the
	// native helpers' and tmuxBells watches tmux's bell flags.
	notices      noticeQueue
	noticeReader *nativeSession.NoticeReader
	tmuxBells    tmuxBells
	// tmuxServers holds back the sessions of a replaced tmux server for one
	// heartbeat (tmux_server.go).
	tmuxServers *tmuxServerWatch
	// programs is the last look at the installed AI CLIs; see programs.go.
	programs         programs
	findPrograms     func(context.Context) protocol.AiPrograms
	programsInterval time.Duration
	installHooks     func(context.Context, *protocol.AiPrograms, bool)
	hooksAllowed     atomic.Int32
	// hooks is the last reading of the hook state; see hooks.go.
	hooks         hookReport
	findHooks     func(context.Context, *protocol.AiPrograms) protocol.HookState
	hooksStamp    func() string
	hooksUnheard  func() []string
	hooksPoll     time.Duration
	hooksInterval time.Duration

	// answerOrder orders a heartbeat's sessions against dispatch results on the
	// socket; answered counts the results sent that may have changed a session.
	// See sendHeartbeat. answered moves only under answerOrder, and is atomic so
	// the sessions reader can read it while sendHeartbeat holds that lock
	// (tmuxServerSessions).
	answerOrder sync.Mutex
	// execHeld keeps the command results that found no connection, and
	// heldSending sends them one sender at a time, in order (exec_held.go).
	// accepted is whether the server has welcomed the current connection.
	execHeld    execHeld
	heldSending sync.Mutex
	accepted    atomic.Bool
	// heldClock replaces time.Now for the held results in a spec.
	heldClock func() time.Time
	answered  atomic.Uint64

	// local* serve the local endpoint (local.go).
	localSocket     string
	localSessions   func(ctx context.Context, pid int) (session protocol.LocalSession, ok, sure bool)
	localAnswerWait time.Duration
	localWaits      localWaits
	handed          handover
	typed           sessionsTyped
	inlets          inlets

	// passes tracks work started off the dispatch goroutine, so shutdown drains
	// it instead of racing it.
	passes sync.WaitGroup

	// ctx is the run context. It is written once at the top of Run and read only
	// by the dispatch goroutine — which is the goroutine Run blocks on, since
	// net.Client.Run reads the socket in line rather than in a goroutine of its
	// own. No lock is needed, and none would help if that ever changed.
	ctx context.Context

	mu             sync.Mutex
	config         protocol.AgentConfig
	repos          []git.DiscoveredRepo
	hostID         string
	heartbeatArmed bool
	gitArmed       bool
}

// New builds an Agent. It does not connect; Run does.
func New(options Options) *Agent {
	logger := options.Logger
	if logger == nil {
		logger = log.Silent()
	}
	version := options.Version
	if version == "" {
		version = DefaultVersion
	}
	// The contract's defaults, in force until the server's `welcome` replaces
	// them. Nothing reports on them: the timers stay stopped until then.
	config := protocol.NewAgentConfig()

	updater := options.Update
	if updater == nil {
		updater = UnsupportedUpdater{}
	}
	ability := options.UpdateAbility
	if ability == nil {
		ability = NoUpdateAbility
	}
	store := options.LedgerStore
	links := options.LinkStore
	stateDir := state.ResolveDir(state.DirInput{Env: environ()})
	protectOwnFiles(options.ConfigPath, stateDir)
	if store == nil || links == nil {
		// Resolved once for both: it probes the filesystem to work out which unit
		// this process is running under, and asking twice would answer twice.
		if store == nil {
			store = git.NewFileStore(stateDir)
		}
		if links == nil {
			links = state.NewLinkStore(stateDir)
		}
	}
	connector := options.Cloudflared
	if connector == nil {
		connector = cloudflared.New(cloudflared.Options{Dir: stateDir, Logger: logger})
	}

	tmuxServerPath := options.TmuxServerFile
	if tmuxServerPath == "" && options.LedgerStore == nil && options.LinkStore == nil && stateDir != "" {
		tmuxServerPath = filepath.Join(stateDir, tmuxServerFile)
	}
	runNotes := options.RunNoteDir
	if runNotes == "" && options.LedgerStore == nil && options.LinkStore == nil && stateDir != "" {
		runNotes = filepath.Join(stateDir, runNoteDir)
	}
	jobsPath := options.JobsDir
	if jobsPath == "" && options.LedgerStore == nil && options.LinkStore == nil && stateDir != "" {
		jobsPath = filepath.Join(stateDir, jobsDir)
	}
	credentialsPath := options.CredentialsDir
	if credentialsPath == "" && options.LedgerStore == nil && options.LinkStore == nil && stateDir != "" {
		credentialsPath = filepath.Join(stateDir, credentialsDir)
	}
	credentialsHome, _ := os.UserHomeDir()
	aiCliDir := options.AiCliDir
	if aiCliDir == "" && options.LedgerStore == nil && options.LinkStore == nil {
		aiCliDir = aicli.DirFor(stateDir, credentialsHome, aicli.MachineID())
	}
	a := &Agent{
		notes:            check.NoteStore{Dir: runNotes},
		jobs:             newHostJobs(jobsPath),
		tmuxServers:      newTmuxServerWatch(tmuxServerPath, time.Now()),
		store:            store,
		links:            links,
		serverURL:        options.URL,
		logger:           logger,
		version:          version,
		update:           updater,
		cloudflared:      connector,
		lookAgain:        make(chan struct{}, 1),
		codexWake:        make(chan struct{}, 1),
		heartbeatReset:   make(chan time.Duration, 1),
		gitReset:         make(chan time.Duration, 1),
		execSlots:        make(chan struct{}, execSlots),
		loginPathFn:      options.LoginPath,
		execPathReady:    make(chan struct{}),
		dispatchSlots:    make(chan struct{}, dispatchSlots),
		checkSlots:       make(chan struct{}, checkSlots),
		dispatchOff:      options.DispatchOff,
		temp:             tempFor(options),
		activity:         options.Activity,
		nativeClient:     options.NativeSessions,
		localSocket:      options.LocalSocket,
		localSessions:    options.LocalSessions,
		localAnswerWait:  options.LocalAnswerWait,
		findPrograms:     options.Programs,
		programsInterval: options.ProgramsInterval,
		findHooks:        options.Hooks,
		hooksStamp:       options.HooksStamp,
		hooksUnheard:     options.HooksUnheard,
		installHooks:     options.InstallHooks,
		hooksPoll:        options.HooksPoll,
		hooksInterval:    options.HooksInterval,
		config:           config,
		repos:            []git.DiscoveredRepo{},
		ctx:              context.Background(),
	}
	// Notes past their age are dropped at start too, not only at the next write.
	a.notes.Prune(time.Now())
	a.handed.settle(logger)
	a.handed.find = a.findCallers
	if a.localSessions == nil {
		a.localSessions = a.findLocalSession
	} else {
		a.handed.find = func(ctx context.Context, texts []*handedText) ([]*protocol.LocalSession, []bool) {
			found, sure := make([]*protocol.LocalSession, len(texts)), make([]bool, len(texts))
			for i, text := range texts {
				session, ok, looked := a.localSessions(ctx, text.caller[0].pid)
				if sure[i] = looked; ok {
					found[i] = &session
				}
			}
			return found, sure
		}
	}
	if a.localAnswerWait <= 0 {
		a.localAnswerWait = localAnswerWait
	}
	a.usage = usage.NewCachedCollector(usage.CachedCollectorOptions{
		TTLSec: config.UsageIntervalSec,
		Log:    logger,
	})
	a.diagnostics = collect.NewDiagnosticsCollector(collect.DiagnosticsOptions{More: options.Diagnostics})
	a.ledger = git.NewDetailLedger(git.DefaultPerRepoCap, store)

	deps := collect.NewDeps(a.usage)
	if options.HeartbeatDeps != nil {
		deps = *options.HeartbeatDeps
	}
	// The diagnostics view is always the agent's own, even when a spec injects
	// the collectors — otherwise the one thing that reports degradation would be
	// the thing a test silently drops.
	deps.Diagnostics = a.diagnostics
	if deps.Log == nil {
		deps.Log = logger
	}
	a.deps = deps
	if options.Activity != nil {
		a.activityHookDir = options.Activity.HookDir()
	}
	a.inlets.since, a.inlets.askTmux = time.Now().UnixMilli(), askTmux
	a.inlets.watch.start = watchTmux
	a.inlets.viewers = func(id string) []int { return a.terminals.TmuxViewers(id) }
	if options.Activity != nil {
		a.inlets.engineInputs = func(session string) uint64 {
			return options.Activity.InputSeq(activity.NativeKey(strings.TrimPrefix(session, "native:")))
		}
	}
	a.inlets.grace, a.inlets.prompt = inletAnswerGrace, inletPromptWait
	if a.activityHookDir != "" {
		a.inlets.store = &activity.HookStore{Dir: a.activityHookDir}
		a.inlets.codex = newCodexInlets(a.inlets.store, a.requestHeartbeat)
	}
	if options.LedgerStore == nil && options.LinkStore == nil && stateDir != "" {
		a.inlets.ledger.path = filepath.Join(stateDir, inletFile)
		a.inlets.keptPath = filepath.Join(stateDir, tmuxKeptFile)
		a.inlets.codex.keepLeft(filepath.Join(stateDir, codexLeftFile), a.inlets.ledger.settle)
	}
	if options.NativeSessions != nil {
		legacy := deps.Sessions
		a.deps.Sessions = func(ctx context.Context) collect.SessionReading {
			// When this look began, before the panes are listed (answer.go).
			began := time.Now()
			options.Activity.LookBegins(began)
			defer a.keepLooking(began)
			defer options.Activity.LookEnds(began)
			var reading collect.SessionReading
			if legacy != nil {
				reading = legacy(ctx)
			} else {
				reading = collect.ReadSessions(ctx, 4000)
			}
			if a.nativeProtocol.Load() < 1 {
				annotateActivity(ctx, options.Activity, nil, reading.Sessions, nil, began)
				return reading
			}
			reading.Present = true
			natives := map[string]nativeSession.Info{}
			reply, err := options.NativeSessions.Request(ctx, nativeSession.Request{Action: "list", Activity: options.Activity != nil})
			if err == nil {
				for _, info := range reply.Sessions {
					natives[info.ID] = info
					entry := protocol.NewMuxSession()
					entry.Name = info.Name
					entry.Attached = info.Attached
					entry.Windows = 1
					backend, id := "native", info.ID
					entry.Backend = &backend
					entry.SessionID = &id
					if info.CreatedAt > 0 {
						created := info.CreatedAt
						entry.CreatedAt = &created
					}
					reading.Sessions = append(reading.Sessions, entry)
				}
			}
			if err == nil {
				// On this word the server ends what belongs to the sessions the beat does not
				// name. An engine that did not answer may hold some, and a list past the
				// protocol's cap is cut below.
				listed := !reply.Partial && len(reply.Sessions) <= 256
				reading.NativeListed = &listed
			}
			if len(reading.Sessions) > 256 {
				reading.Sessions = reading.Sessions[len(reading.Sessions)-256:]
			}
			annotateActivity(ctx, options.Activity, options.NativeSessions, reading.Sessions, natives, began)
			return reading
		}
	} else if options.Activity != nil {
		inner := deps.Sessions
		a.deps.Sessions = func(ctx context.Context) collect.SessionReading {
			// When this look began, before the panes are listed (answer.go).
			began := time.Now()
			options.Activity.LookBegins(began)
			defer a.keepLooking(began)
			defer options.Activity.LookEnds(began)
			var reading collect.SessionReading
			if inner != nil {
				reading = inner(ctx)
			} else {
				reading = collect.ReadSessions(ctx, 4000)
			}
			annotateActivity(ctx, options.Activity, nil, reading.Sessions, nil, began)
			return reading
		}
	}

	if options.NativeSessions != nil {
		// Notices raised before this agent started were the previous one's to
		// report; a restart does not report them again.
		a.noticeReader = nativeSession.NewNoticeReader(time.Now())
	}
	sessions := a.deps.Sessions
	if sessions == nil {
		sessions = func(ctx context.Context) collect.SessionReading { return collect.ReadSessions(ctx, 4000) }
	}
	a.deps.Sessions = a.tmuxServerSessions(a.noticeSessions(a.markInlets(a.typed.keep(sessions))))

	a.credentials = credential.New(credential.Options{
		Logger: logger,
		Wait:   options.CredentialsWait,
		Dir:    credentialsPath,
		Home:   credentialsHome,
		Own:    ownFolders(aiCliDir),
		// Of a random token of more than 100 bits, so nothing can be learned from it.
		Identity: identityOf(options.URL, options.Token),
		// The file viewer, the downloads and the git reader hand none of them out.
		Protect: fs.ProtectDelivered,
		Send: func(state protocol.AgentCredentialState) bool {
			return a.client.Send(&protocol.CredentialStateFrame{State: state})
		},
	})
	a.aiClis = aicli.New(aicli.Options{
		Logger:    logger,
		Dir:       aiCliDir,
		Home:      credentialsHome,
		LoginPath: a.waitLoginPath,
		Changed: func() {
			select {
			case a.lookAgain <- struct{}{}:
			default:
			}
		},
		Send: func(state protocol.AgentAiCliState) bool {
			return a.client.Send(&protocol.AiCliStateFrame{State: state})
		},
	})
	a.terminals = term.NewManager(term.Options{
		Native:      options.NativeSessions,
		Environment: a.credentials.Environment,
		Logger:      logger,
		Send: func(frame protocol.TerminalServerFrame) {
			a.client.Send(&protocol.TerminalUpstream{Frame: frame})
		},
		MaxPendingBytes: config.TerminalBufferBytes,
		Spawn:           options.SpawnPTY,
		Typed:           a.typedKey("tmux", tmuxTyped(options.Activity)),
		TypedKeys:       a.viewerKeys(options.Activity),
		NativeTyped:     a.typedKey("native", nil),
		Input:           a.inlets.input,
	})
	hello := BuildHello(options.Hostname, version, options.URL, ability())
	if options.NativeSessions != nil {
		rename, untyped := true, true
		hello.Terminal = protocol.AgentTerminalAbility{NativeSessions: true, ScreenProtocol: 1, RenameSessions: &rename, EndUntyped: &untyped}
	}
	// Said either way, so a server can tell "turned off on this host" from an
	// agent that predates dispatch.
	dispatch := options.Activity != nil && !options.DispatchOff
	hello.Terminal.Dispatch = &dispatch
	if dispatch {
		clears := true
		hello.Terminal.StartClearsLine = &clears
	}
	// False on Windows, where a job's processes cannot all be found (internal/jobs).
	hello.Commands.Jobs = a.jobs.store != nil
	installs := a.aiClis.Ability()
	hello.AiClis = &installs
	a.client = net.New(net.Options{
		URL:   options.URL,
		Token: options.Token,
		Hello: hello,
		// Each connection's hello carries the last look at the AI CLIs, which
		// is also what that connection then knows (programs.go).
		BeforeHello: func(hello *protocol.AgentHello) {
			hello.AIPrograms = a.programs.forHello()
			// What the host holds changes as well. The connection by which an update tries out a
			// new binary sends no hello, so the server gives that one nothing.
			keeps := a.credentials.Ability()
			hello.Credentials = &keeps
			// The hello does not carry the hook state; the first beat does.
			a.hooks.connected()
		},
		Logger:       logger,
		OnDownstream: a.onDownstream,
		OnDisconnect: func() {
			// ⚠ COUNTED BEFORE THE CLOSE, AND LOGGED EVEN WHEN IT IS ZERO. This is
			// the line that tells a socket DROP apart from a socket STALL, and the
			// two are indistinguishable from the browser: both look like every pane
			// on the host going quiet at once. If this line is absent while panes
			// froze, the socket stayed up and the stall is downstream (see the slow
			// write and lock-wait lines); if it is present, the panes died with the
			// connection and reattached, which is a different bug with a different
			// fix. Guessing which one it was is what cost the previous rounds.
			shell, session := a.terminals.Counts()
			a.logger.Warn("Socket dropped, closing terminals",
				log.F("shellPanes", shell),
				log.F("sessionPanes", session))
			// The ptys belong to this socket; a `session` terminal loses only its
			// viewer because the multiplexer session outlives it.
			a.terminals.CloseAll()
			// A question that left on this socket cannot be answered on the next one.
			a.localWaits.dropAll()
			a.accepted.Store(false)
			a.credentials.Disconnected()
			a.aiClis.Disconnected()
		},
		OnRefused: a.recordRefusal,
		OnEnd:     options.OnSessionEnd,
	})
	return a
}

// Run connects and stays connected until ctx is cancelled, then shuts down
// cleanly. It blocks; the daemon runs it as its main loop.
//
// The returned error is nil on a clean shutdown. Nothing else is fatal: a failed
// collector contributes its own empty value and a dropped socket is retried, so
// the one way out of this loop is the context.
func (a *Agent) Run(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	a.ctx = ctx
	go a.readLoginPath(ctx)

	// Two loops, not one. A git pass costs seconds on a large checkout and a
	// heartbeat is due every five, so a shared timer would make the cheap
	// collector wait behind the expensive one — and the heartbeat is the frame
	// that decides whether the dashboard thinks this host is alive.
	var timers sync.WaitGroup
	timers.Add(12)
	go func() { defer timers.Done(); a.tick(ctx, "heartbeat", a.heartbeatReset, a.heartbeatPass) }()
	go func() { defer timers.Done(); a.tick(ctx, "git", a.gitReset, a.gitPass) }()
	// A third loop rather than a job on one of the two above: this one must report
	// what the OTHER work did to the socket, so it cannot share a timer with the
	// thing it is measuring — a summary emitted from inside the git pass would
	// always be read at the same phase of that pass and would never see the rest.
	go func() { defer timers.Done(); a.transportStats(ctx) }()
	go func() { defer timers.Done(); a.transferCleanup(ctx) }()
	go func() { defer timers.Done(); a.watchActivity(ctx, a.activityHookDir) }()
	go func() { defer timers.Done(); a.lookPrograms(ctx, a.findPrograms, a.programsInterval) }()
	go func() {
		defer timers.Done()
		a.lookHooks(ctx, a.findHooks, a.hooksStamp, a.hooksPoll, a.hooksInterval)
	}()
	go func() { defer timers.Done(); a.watchNotices(ctx) }()
	go func() { defer timers.Done(); a.watchCodexQueue(ctx) }()
	go func() { defer timers.Done(); a.inlets.codex.sweepLeft(ctx) }()
	go func() { defer timers.Done(); a.credentials.Run(ctx) }()
	go func() { defer timers.Done(); a.aiClis.Run(ctx) }()
	if a.jobs.store != nil {
		timers.Add(1)
		go func() { defer timers.Done(); a.watchJobs(ctx) }()
	}
	if a.localSocket != "" {
		timers.Add(1)
		go func() { defer timers.Done(); a.serveLocal(ctx) }()
	}

	// Blocks until ctx ends, reconnecting on its own in between. Downstream
	// frames are dispatched on THIS goroutine.
	a.client.Run(ctx)

	// Shutdown order matters. Timers first, so nothing new starts; then drain the
	// passes, which may be holding a git runner or writing the ledger and whose
	// Send now simply fails; the socket is already closed by the client on its
	// way out, which took the ptys with it through OnDisconnect. CloseAll here is
	// for the case that misses — a Run that never connected still owns whatever
	// was opened.
	cancel()
	timers.Wait()
	a.passes.Wait()
	a.inlets.watch.end()
	a.terminals.CloseAll()
	a.cloudflared.Close()
	term.FinishKills()
	return nil
}

// EndTerminals closes every pane and returns once the programs it ended are gone. For a
// process about to exit while its connection is up: the server is told nothing, so it
// keeps the panes for the agent that starts next. A native session loses only its viewer.
func (a *Agent) EndTerminals() {
	a.terminals.Leave()
	term.FinishKills()
}

// HostID is the identity this server assigned, or "" before `welcome`. Read by
// `doctor` and by specs.
func (a *Agent) HostID() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.hostID
}

// Config is the configuration currently in force.
func (a *Agent) Config() protocol.AgentConfig {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.config
}

// TerminalBufferBytes is the live per-pane output cap.
func (a *Agent) TerminalBufferBytes() int { return a.terminals.BufferBytes() }

// TerminalPanes is how many panes are open of each kind.
//
// It exists for the updater, which reports the pair with `accepted`: a restart
// ends the shell panes and everything running in them, while the session panes
// re-attach. The daemon hands this method to the update engine after building
// the agent — the engine is an argument to New, so the wiring cannot go the
// other way.
func (a *Agent) TerminalPanes() (shell, session int) { return a.terminals.Counts() }

// UsageIntervalSec is the live usage refresh interval.
func (a *Agent) UsageIntervalSec() int { return a.usage.TTL() }

// Version is what this build reports in `hello`.
func (a *Agent) Version() string { return a.version }

// BuildHello is the first frame on every connection.
//
// hostname empty asks the OS; version empty is DefaultVersion. serverURL is only
// read to work out which of this host's addresses reaches it — see address.go,
// and note that nothing is sent to it here. The capability list is this build's,
// and it is ⚠ a closed enum in the contract — inventing a member an older server
// does not know fails the whole `hello`, and that host silently vanishes from
// the dashboard. Anything that needs to grow on its own goes in a separate
// object (`update`, `connectors`) instead.
func BuildHello(hostname, version, serverURL string, ability protocol.AgentUpdateAbility) protocol.AgentHello {
	if hostname == "" {
		hostname, _ = os.Hostname()
	}
	if version == "" {
		version = DefaultVersion
	}
	hello := protocol.NewAgentHello()
	hello.ProtocolVersion = protocol.ProtocolVersion
	hello.Conversation = new(true)
	hello.AgentVersion = clip(version, maxVersion)
	hello.Hostname = clip(hostname, maxHostname)
	// Empty when the kernel will not say and no interface qualifies — a real
	// answer, and the contract defaults it, so nothing here can fail the frame.
	hello.Address = clip(PrimaryAddress(serverURL), maxHostname)
	hello.OS = runtime.GOOS
	hello.DistributionID = distributionID(hello.OS, "/")
	hello.Arch = runtime.GOARCH
	// Lets the server see that a host restarted between two connections. The
	// session helper reads the same value to decide what may be reopened. Absent
	// where the platform has none — never an empty string the contract refuses.
	if boot := sys.BootID(); boot != "" {
		hello.BootID = &boot
	}
	hello.Capabilities = []protocol.AgentCapability{
		protocol.CapabilityMetrics,
		protocol.CapabilitySessions,
		protocol.CapabilityTerminal,
		protocol.CapabilityGit,
		protocol.CapabilityUsage,
		protocol.CapabilityServices,
		protocol.CapabilityExec,
	}
	// ⚠ ANNOUNCED ONLY WHEN THERE IS SOMEWHERE TO BROWSE. A service account with
	// no usable home has nothing to offer, and a screen that drew the control
	// anyway would put a button there that can only ever answer with an error.
	// The server reads this exactly the way it reads `exec`.
	if fsRoot, err := fs.Open(term.HomeDir()); err == nil {
		fsRoot.Close()
		hello.Capabilities = append(hello.Capabilities, protocol.CapabilityFiles)
		hello.Capabilities = append(hello.Capabilities, protocol.CapabilityFilesTransfer)
	}
	hello.Update = ability
	hello.Connectors.Cloudflared = true
	hello.Commands.ExecOutput = true
	return hello
}

// onDownstream applies one server frame. It runs on the goroutine Run blocks on,
// which is also the read loop — so nothing here may block for long.
func (a *Agent) onDownstream(frame protocol.DownstreamFrame) {
	switch f := frame.(type) {
	case *protocol.WelcomeFrame:
		a.nativeProtocol.Store(int32(f.TerminalScreenProtocol))
		a.welcome(f)
	case *protocol.ConfigFrame:
		a.logger.Info("Adopted updated configuration")
		a.applyConfig(f.Config)
	case *protocol.PingFrame:
		// Answered inside the read loop (internal/net) rather than here: the pong
		// must go out even while this handler is busy, because the server drops a
		// host that answered neither ping within 30 seconds.
	case *protocol.CollectFrame:
		// An explicit refresh, so a click does not wait out the interval. The pass
		// itself refuses to double-run.
		switch f.What {
		case protocol.CollectHeartbeat:
			a.spawnPass("heartbeat", a.heartbeatPass)
		case protocol.CollectRemote:
			// ⚠ ITS OWN PASS, NOT PART OF THE GIT ONE. Every other collector reads
			// local files; this one waits on a network per repository, so folding it
			// into the periodic pass would make that pass as slow as the slowest
			// unreachable remote on the host — every interval, forever.
			a.spawnPass("remote", a.remotePass)
		default:
			a.spawnPass("git", a.gitPass)
		}
	case *protocol.TerminalDownstream:
		// Straight through to the manager, which owns every pane and serialises
		// what goes back up this socket.
		if a.nativeProtocol.Load() != 1 {
			id := ""
			switch terminal := f.Frame.(type) {
			case *protocol.TerminalOpen:
				if terminal.Target.Backend != nil && *terminal.Target.Backend == "native" {
					id = terminal.TermID
				}
			case *protocol.TerminalSessionControl:
				id = terminal.TermID
			case *protocol.TerminalViewport:
				id = terminal.TermID
			}
			if id != "" {
				a.client.Send(&protocol.TerminalUpstream{Frame: &protocol.TerminalError{Type: protocol.TermError, TermID: id, Message: "NATIVE_SESSIONS_UNSUPPORTED"}})
				return
			}
		}
		a.terminals.Handle(f.Frame)
	case *protocol.CommitDetailFrame:
		repoPath, shas := f.RepoPath, slices.Clone(f.Shas)
		a.spawnPass("detail", func(ctx context.Context) { a.detailPass(ctx, repoPath, shas) })
	case *protocol.FileTreeFrame:
		repoPath, sha := f.RepoPath, f.SHA
		a.spawnPass("tree", func(ctx context.Context) { a.treePass(ctx, repoPath, sha) })
	case *protocol.FileContentFrame:
		repoPath, sha, path := f.RepoPath, f.SHA, f.Path
		a.spawnPass("blob", func(ctx context.Context) { a.blobPass(ctx, repoPath, sha, path) })
	case *protocol.FsListFrame:
		// Legacy operations remain available to older servers.
		// Off the read loop like every other pass: a directory on a cold disk can
		// take longer than the socket may be left unread.
		id, path := f.RequestID, f.Path
		a.spawnPass("fsList", func(ctx context.Context) { a.fsListPass(ctx, id, path) })
	case *protocol.FsReadFrame:
		id, path, temp := f.RequestID, f.Path, f.Temp
		a.spawnPass("fsRead", func(ctx context.Context) { a.fsReadPass(ctx, id, path, temp) })
	case *protocol.FsResolveFrame:
		id, session, paths := f.RequestID, f.Session, slices.Clone(f.Paths)
		a.spawnPass("fsResolve", func(ctx context.Context) { a.fsResolvePass(ctx, id, session, paths) })
	case *protocol.FsGetFrame:
		id, path, offset, length, temp := f.RequestID, f.Path, f.Offset, f.Length, f.Temp
		a.spawnPass("fsGet", func(ctx context.Context) { a.fsGetPass(ctx, id, path, offset, length, temp) })
	case *protocol.FsPutFrame:
		id, path, offset, data, create := f.RequestID, f.Path, f.Offset, f.Data, f.Create
		a.spawnPass("fsPut", func(ctx context.Context) { a.fsPutPass(ctx, id, path, offset, data, create) })
	case *protocol.FsDeleteFrame:
		id, path, recursive := f.RequestID, f.Path, f.Recursive
		a.spawnPass("fsDelete", func(ctx context.Context) { a.fsDeletePass(ctx, id, path, recursive) })
	case *protocol.FsTransferFrame:
		request := f.Transfer
		a.spawnPass("fsTransfer", func(ctx context.Context) { a.fsTransferPass(ctx, request) })
	case *protocol.DetailAckFrame:
		// The server HAS these, so they are never rebuilt again — across restarts.
		a.ledger.Ack(f.RepoPath, f.Shas)
		a.logger.Debug("Recorded stored details",
			log.F("repoPath", f.RepoPath),
			log.F("count", len(f.Shas)))
	case *protocol.UpdateFrame:
		a.handleUpdate(f.Update)
	case *protocol.ExecFrame:
		// Off this goroutine: the read loop must not wait out a command's timeout.
		command := f.Exec
		a.spawnPass("exec", func(ctx context.Context) { a.handleExec(ctx, command) })
	case *protocol.CredentialsFrame:
		// Here and in order: a command that comes after it runs with these.
		a.credentials.Receive(f.Credentials)
	case *protocol.AiClisFrame:
		a.aiClis.Receive(f.AiClis)
	case *protocol.JobStartFrame, *protocol.JobStopFrame, *protocol.JobCheckFrame:
		a.onJobFrame(frame)
	case *protocol.DispatchFrame:
		command := f.Dispatch
		a.spawnPass("dispatch", func(ctx context.Context) { a.handleDispatch(ctx, command) })
	case *protocol.LocalResultFrame:
		if !a.localWaits.settle(f.Result) {
			a.logger.Debug("Local answer with nobody waiting", log.F("op", f.Result.Op), log.F("code", f.Result.Code))
		}
	case *protocol.SessionCheckFrame:
		command := f.Check
		a.spawnPass("sessionCheck", func(ctx context.Context) { a.handleSessionCheck(ctx, command) })
	}
}

func (a *Agent) welcome(frame *protocol.WelcomeFrame) {
	// Before anything else: the server reopens the panes it held for this host
	// right after this, and they must find the reconnect grace already running.
	a.terminals.ServerConnected()
	a.mu.Lock()
	a.hostID = frame.HostID
	a.mu.Unlock()
	// Reaching an open socket is not being accepted; a welcome is. Only now does
	// the retry counter reset.
	a.client.MarkHealthy()
	// And only now do the command results that ended while there was no connection
	// go out. Not on this goroutine: it reads the socket, and each send may wait.
	a.accepted.Store(true)
	go a.sendHeldResults()
	// The jobs of this host the same way: what runs, and what ended meanwhile.
	a.jobs.welcomed(frame.HostID)
	a.credentials.Welcomed(frame.HostID)
	// And only now is a self-update committed — for the same reason, one line
	// later. An updater that replaced this binary has been waiting for exactly
	// this event to clear its probation marker and report the outcome; a process
	// that started and could not connect is what the marker exists to catch.
	// Inline, like the ledger below: it is two small file reads, and deferring it
	// would delay a report this connection has already earned.
	a.commitUpdate()
	// And only now is the breadcrumb written, for the third time on the same
	// argument: `welcome` is acceptance, an open socket is not. Inline like the
	// two above — one small 0600 write, and the moment worth recording is exactly
	// this one.
	a.recordConnected(frame)
	// Before the first git pass: whatever this server already stored is work this
	// agent must not redo.
	a.ledger.Adopt(frame.HostID)
	a.logger.Info("Adopted server configuration",
		log.F("hostId", frame.HostID),
		log.F("serverVersion", frame.ServerVersion))
	a.applyConfig(frame.Config)
	// The first heartbeat that reaches this server has the idle Codex sessions looked at.
	a.codexDue.Store(true)
	// Both at once, and neither on this goroutine: the first heartbeat is what
	// puts values on the card, and it must not wait behind a git scan of every
	// configured root.
	a.spawnPass("heartbeat", a.heartbeatPass)
	a.spawnPass("git", a.gitPass)
}

// recordConnected leaves the breadcrumb `pdmux-agent instances` reads.
//
// ⚠ THE EXPIRY IS OPTIONAL AND STAYS OPTIONAL. A server too old to send it says
// nothing, and a token minted without one has none — both arrive as nil, and
// neither is a date. Recording 0 for either would put an expiry in the past into
// the file and make a healthy agent read as one whose credential lapsed.
func (a *Agent) recordConnected(frame *protocol.WelcomeFrame) {
	connect := state.Connect{
		Server: a.serverURL,
		HostID: frame.HostID,
		At:     time.Now(),
	}
	if frame.TokenExpiresAt != nil {
		// Unparseable means the server said something this build does not
		// understand. Leaving the field out is the honest answer; claiming an
		// expiry we could not read would be worse than admitting we have none.
		if at, err := time.Parse(time.RFC3339, *frame.TokenExpiresAt); err == nil {
			connect.TokenExpiresAt = at.Unix()
		}
	}
	err := a.links.Connected(connect)
	if err != nil {
		// Costs the offline answer and nothing else — the agent is connected, which
		// is the state the file was about to describe. A read-only state directory
		// must not turn a working session into a failure.
		a.logger.Warn("Cannot record this connection", log.F("error", err))
	}
}

// recordRefusal is the other half, and the half that matters: it runs when the
// server would NOT take this agent, which is the case nothing anywhere could
// answer before. It is called from the client's retry loop, off this goroutine.
func (a *Agent) recordRefusal(reason net.Reason) {
	// ⚠ ONLY A HOST THAT IS NO MORE. A refused token says nothing about the host: it may
	// have expired, and the host's credentials are still its own.
	if reason == net.ReasonHostDeleted {
		a.credentials.HostDeleted()
		a.aiClis.HostDeleted()
	}
	if err := a.links.Refused(a.serverURL, string(reason), time.Now()); err != nil {
		a.logger.Warn("Cannot record this refusal", log.F("error", err), log.F("refusal", string(reason)))
	}
}

// applyConfig adopts what the server sent — LIVE, without a reconnect. A server
// that raises a terminal buffer or a probe timeout is reacting to a host that is
// misbehaving right now, and "restart the agent to apply it" is not an answer at
// that moment.
func (a *Agent) applyConfig(config protocol.AgentConfig) {
	a.mu.Lock()
	previous := a.config
	a.config = config
	// A timer that has never been armed must be armed even when the interval
	// happens to equal the default — until `welcome` the loops are stopped.
	retuneHeartbeat := !a.heartbeatArmed || previous.HeartbeatSec != config.HeartbeatSec
	retuneGit := !a.gitArmed || previous.GitIntervalSec != config.GitIntervalSec
	a.heartbeatArmed, a.gitArmed = true, true
	a.mu.Unlock()

	a.usage.SetProviders(usage.NewProviders(config.UsageProviders, usage.RegistryOptions{}))
	a.usage.SetTTL(config.UsageIntervalSec)
	a.terminals.SetBufferBytes(config.TerminalBufferBytes)
	a.cloudflared.Apply(a.ctx, config.Cloudflared)
	// Observations about the previous roots/providers describe a configuration
	// that no longer exists; keeping them would report a root nobody asked for.
	if !slices.Equal(previous.GitRoots, config.GitRoots) ||
		!slices.Equal(previous.UsageProviders, config.UsageProviders) {
		a.diagnostics.Reset()
	}
	a.applyProfiles(config.AIProfiles)
	// ⚠ ONLY EVER A REFUSAL: saying yes, or nothing, turns on nothing the host or the
	// account has off.
	if config.Hooks != nil && !config.Hooks.Auto {
		a.hooksAllowed.Store(hooksRefused)
	} else {
		a.hooksAllowed.Store(hooksAllowed)
	}
	if retuneHeartbeat {
		retune(a.heartbeatReset, time.Duration(config.HeartbeatSec)*time.Second)
	}
	if retuneGit {
		retune(a.gitReset, time.Duration(config.GitIntervalSec)*time.Second)
	}
}

// applyProfiles puts the server's AI profiles over the built-ins. One that does
// not compile is left out and reported; the others, and the rest of the
// config, apply regardless.
func (a *Agent) applyProfiles(defs []protocol.AiProfile) {
	server, problems := activity.Compile(defs)
	invalid := make([]string, 0, len(problems))
	for _, problem := range problems {
		invalid = append(invalid, problem.ID+" ("+problem.Message+")")
	}
	a.diagnostics.NoteAIProfiles(invalid)
	if a.activity != nil {
		a.activity.SetProfiles(activity.Merge(activity.Builtin(), server))
	}
}

// tick runs one collector on an interval the server may change at any moment.
func (a *Agent) tick(ctx context.Context, name string, reset <-chan time.Duration, pass func(context.Context)) {
	// Stopped until the server's first config arrives. The TypeScript created the
	// interval inside applyConfig for the same reason: a host that reported before
	// it heard from the server would be reporting the agent's defaults rather than
	// the fleet's, on a schedule nobody chose.
	ticker := time.NewTicker(time.Hour)
	ticker.Stop()
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case interval := <-reset:
			ticker.Reset(interval)
		case <-ticker.C:
			a.spawnPass(name, pass)
		}
	}
}

// transportStats summarises the socket and the send lock on a fixed timer.
//
// ⚠ IT EXISTS BECAUSE THE THRESHOLDS ALONE WERE NOT ENOUGH. The warnings above
// fire when one write or one lock wait crosses a bar that was guessed before
// anyone had a distribution to guess from — and on the first reproduction after
// they shipped, a person watched a terminal lag while every counter read zero.
// Zero means "nothing crossed 250ms", not "nothing was wrong", and there was no
// way to tell those apart. This line makes them distinguishable: it prints what
// normal looks like on this host, so the next report can be compared against a
// number rather than an assumption.
func (a *Agent) transportStats(ctx context.Context) {
	ticker := time.NewTicker(transportStatsInterval)
	defer ticker.Stop()
	lastInfo := time.Now()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			writes, bytes := a.client.DrainWriteStats()
			locks := a.terminals.DrainLockWaitStats()
			// An idle host says nothing. A summary of zero frames is noise that
			// would make the interesting lines harder to find in journald, which is
			// where somebody will be reading these under time pressure.
			if writes.Count == 0 {
				continue
			}
			shell, session := a.terminals.Counts()
			// ⚠ THE PROCESS'S OWN SIZE IS PART OF THE MEASUREMENT, because the thing
			// that actually made terminals fast again was RESTARTING THIS PROCESS —
			// no code fixed anything. systemd's accounting caught it after the fact:
			// agents replaced at ~22 hours had peaked at 141-191 MB against ~50 MB
			// for a fresh one, and the host that felt slowest was the one that had
			// grown most and begun to swap. That is the "worse the longer it is
			// open" report, measured. Growth here IS the hypothesis, so it has to be
			// on the same line as the latency it is supposed to explain.
			//
			// `goroutines` is the load-bearing field: heap can grow for honest
			// reasons, but a goroutine count that climbs with `opensTotal` while
			// `panes` stays flat is a pane that was closed and never let go — which
			// is the leak this is looking for, stated as a number.
			var mem runtime.MemStats
			runtime.ReadMemStats(&mem)
			// ⚠ THE HOST'S OWN LOAD BELONGS ON THIS LINE, because every other number
			// here is measured DOWNSTREAM of where the delay is felt. A keystroke goes
			// pty write -> multiplexer -> the program -> redraw -> pty read, and only
			// then reaches anything timed above. Measured on a host reported slow with
			// "cpu is fine at 11%": its coding-agent processes had 99-155 MB each
			// swapped out, so every redraw faulted pages back in and stalled while the
			// cpu sat idle — invisible in cpu%, but load1 counts uninterruptible sleep
			// and rises for exactly that. Without it, "all my numbers are zero and the
			// user says it is slow" has no next step.
			fields := []log.Field{
				log.F("writes", writes.Count),
				log.F("writeP50Ms", writes.P50.Milliseconds()),
				log.F("writeP95Ms", writes.P95.Milliseconds()),
				log.F("writeMaxMs", writes.Max.Milliseconds()),
				log.F("lockWaits", locks.Count),
				log.F("lockP95Ms", locks.P95.Milliseconds()),
				log.F("lockMaxMs", locks.Max.Milliseconds()),
				log.F("bytes", bytes),
				log.F("panes", shell+session),
				log.F("opensTotal", a.terminals.OpenedTotal()),
				log.F("goroutines", runtime.NumGoroutine()),
				log.F("heapMB", mem.HeapAlloc>>20),
				log.F("sysMB", mem.Sys>>20),
			}
			// Omitted rather than reported as zero when the host will not say: a load
			// of 0.00 and "there is no /proc/loadavg here" are opposite readings, and
			// a field that cannot tell them apart is worse than an absent one.
			if load1, ok := collect.ReadLoad1(); ok {
				fields = append(fields, log.F("load1", load1))
			}
			if statsWorthInfo(writes, locks, time.Since(lastInfo)) {
				lastInfo = time.Now()
				a.logger.Info("Transport stats", fields...)
			} else {
				a.logger.Debug("Transport stats", fields...)
			}
		}
	}
}

// spawnPass runs one pass off the caller's goroutine, so neither a retune nor
// the read loop waits on a collector. Overlap is refused by the pass itself.
func (a *Agent) spawnPass(name string, pass func(context.Context)) {
	ctx := a.ctx
	a.passes.Add(1)
	go func() {
		defer a.passes.Done()
		defer a.recoverPass(name)
		started := time.Now()
		pass(ctx)
		// ⚠ A PASS IS OFF THE HOT PATH BUT NOT OFF THE WIRE. Every pass ends by
		// sending, and those sends share one socket with every terminal on this
		// host, so a pass that runs long is a candidate for the freeze the panes
		// felt. The git pass batches up to 512 KiB across 8 repos per frame and the
		// usage pass runs INSIDE the heartbeat with a 20s RPC timeout — both are
		// large enough to matter and neither was timed anywhere.
		if elapsed := time.Since(started); elapsed >= slowPass {
			a.logger.Warn("Slow pass",
				log.F("pass", name),
				log.F("ms", elapsed.Milliseconds()))
		}
	}()
}

// recoverPass is the Go shape of the TypeScript's per-pass try/catch. There it
// cost one pass; here an unrecovered panic in a goroutine takes the daemon down
// on the host it was installed to watch.
func (a *Agent) recoverPass(name string) {
	panicked := recover()
	if panicked == nil {
		return
	}
	a.logger.Error("Pass failed", log.F("pass", name), log.F("panic", panicked))
}

// retune hands a timer loop a new interval without ever blocking the caller: a
// `config` frame arrives on the read loop, and that goroutine must not wait on a
// collector to notice it. The channel holds one value — the newest wins, since a
// superseded interval is not worth applying.
func retune(reset chan time.Duration, interval time.Duration) {
	if interval <= 0 {
		return
	}
	select {
	case <-reset:
	default:
	}
	select {
	case reset <- interval:
	default:
	}
}

// environ is the process environment as a map, for state.ResolveDir — which
// reads PDMUX_STATE_DIR, XDG_STATE_HOME and HOME to decide where a systemd unit,
// a user unit and a bare shell each keep their ledger.
func environ() map[string]string {
	values := os.Environ()
	out := make(map[string]string, len(values))
	for _, entry := range values {
		if key, value, found := strings.Cut(entry, "="); found {
			out[key] = value
		}
	}
	return out
}

// clip truncates to the contract's cap. Bytes rather than runes: every field it
// guards is a hostname or a version, and a value long enough to need clipping is
// already not what the operator meant.
func clip(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return text[:limit]
}

// tempFor is the temporary-folder access this agent offers: none when the host's
// config turned it off, and none on a platform where the owner cannot be checked.
func tempFor(options Options) *fs.Temp {
	if options.TempFilesOff {
		return nil
	}
	return fs.DefaultTemp()
}

// identityOf names this registration at its server without giving away its token.
func identityOf(url, token string) string {
	sum := sha256.Sum256([]byte(url + "\n" + token))
	return hex.EncodeToString(sum[:8])
}

// protectOwnFiles tells the file readers which files are the agent's own: the config
// file this run read (made absolute here, at start), the folders that hold config
// files (this run's, the per-user one, the system one) and the state folder.
func protectOwnFiles(configPath, stateDir string) {
	protection := fs.Protection{
		ConfigPath: configPath,
		ConfigDirs: []string{filepath.Dir(config.SystemConfigPath)},
		StateDirs:  []string{stateDir},
	}
	if home, err := os.UserHomeDir(); err == nil {
		protection.ConfigDirs = append(protection.ConfigDirs, filepath.Dir(config.UserConfigPath(home)))
	}
	fs.Protect(protection)
}
