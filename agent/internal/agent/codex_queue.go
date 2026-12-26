package agent

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/semver"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// An idle Codex session is told of its notes through Codex's own queue, `codex queue`: the
// agent asks for the session, since Codex has no hook that runs beside it
// (docs/SESSION-NOTES.md §3). Measured with 0.180.0: an idle conversation starts on it at once
// with a shared app server, and within ten seconds without: Codex looks at its queue on a timer
// that nothing outside it can wake. What a person typed so far stays.
//
// ⚠ ONLY WHERE THE HOOKS OF THIS TERMINAL'S OWN CODEX NAMED THE CONVERSATION. With a shared app
// server the hooks run in the server and name no terminal, and a guess is worse than none:
// a message queued to a conversation the terminal has left (`/new`) runs there unseen.

const (
	codexQueueEvery = 20 * time.Second
	// codexQueueSince is the version it was measured with.
	codexQueueSince = "0.180.0"
	codexQueueRun   = 30 * time.Second
	// codexQueueOff is the time between two questions while notes may not wake the session.
	codexQueueOff = time.Minute
	// codexQueueFailed is how long a session is not asked for after its Codex took no word. The
	// server types nothing where it is asked, and tells a note again after 10 minutes.
	codexQueueFailed = 15 * time.Minute
	codexHome        = "CODEX_HOME"
)

// codexIdle is a session whose Codex runs no turn: its input box is empty, or holds a draft.
type codexIdle struct {
	native, tmux, conversation string
	humanAt                    int64
	// seen is what the last look showed of the session.
	seen *protocol.MuxActivity
}

// codexQueue is what the loop does its work with; a test replaces the parts.
type codexQueue struct {
	store *activity.HookStore
	// at is the terminal that holds the conversation.
	at func(context.Context, codexIdle) (codexTerminal, bool)
	// shows is whether that terminal still shows the conversation, as the chat asks it.
	shows func(context.Context, codexIdle, codexTerminal) bool
	// stopped is, by session, the record's time when a person was seen to have stopped a turn.
	stopped map[string]int64
	find    func(context.Context, int) (session protocol.LocalSession, ok, sure bool)
	ask     func(context.Context, local.Request, protocol.LocalSession) local.Response
	// conn is the connection to the server now.
	conn  func() uint64
	wakes func(local.Response) (on, known bool)
	argv  func(int) []string
	// program is the file a process runs, and env a variable it was started with.
	program func(int) string
	env     func(pid int, name string) (value string, known bool)
	// run runs Codex with home as its CODEX_HOME, "" for its own default.
	run func(ctx context.Context, home, name string, args ...string) (string, error)
	own func(key string) (done func())
	now func() time.Time
	// command is how the session's shell runs this agent.
	command string
	logger  *log.Logger
	// unsaid is the connection, plus one, whose server does not say whether notes may wake.
	unsaid uint64
	// versions is what each Codex said its version is, by its file and when that was written.
	versions map[string]string
	// rests is when to look next at a session that notes may not wake now, or whose Codex takes none.
	rests map[string]time.Time
	// refused is, for a session that rests on its server's "may not", the connection that was said on.
	refused map[string]uint64
}

// codexTerminal is where a conversation is: the terminal's key and its session's in the hook
// store, and the Codex there.
type codexTerminal struct {
	key, session string
	pid          int
}

func (a *Agent) newCodexQueue() *codexQueue {
	store := &activity.HookStore{Dir: a.activityHookDir}
	command, _ := os.Executable()
	return &codexQueue{
		store: store, find: a.localSessions, ask: a.askServer, wakes: local.NoteWakes, own: a.activity.OwnPrompt,
		now: time.Now, command: command, logger: a.logger,
		conn:     func() uint64 { conn, _ := a.localWaits.current(); return conn },
		versions: map[string]string{}, rests: map[string]time.Time{},
		at: func(ctx context.Context, idle codexIdle) (codexTerminal, bool) {
			return codexKey(ctx, store, idle)
		},
		shows: func(ctx context.Context, idle codexIdle, at codexTerminal) bool {
			record, ok := store.Read(at.key)
			session := "native:" + idle.native
			if idle.native == "" {
				session = "tmux:" + idle.tmux
			}
			return ok && idle.seen != nil && a.inlets.untouched(session, at.key, a.tmuxOnce(ctx), idle.seen, record)
		},
		program: activity.ProgramOf, env: activity.EnvOf,
		argv: func(pid int) []string {
			if table, ok := activity.Snapshot(); ok {
				return table.Argv(pid)
			}
			return nil
		},
		run: runCodex,
	}
}

func runCodex(ctx context.Context, home, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, codexQueueRun)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = slices.DeleteFunc(os.Environ(), func(entry string) bool { return strings.HasPrefix(entry, codexHome+"=") })
	if home != "" {
		cmd.Env = append(cmd.Env, codexHome+"="+home)
	}
	out, err := cmd.Output()
	return string(out), err
}

func codexKey(ctx context.Context, store *activity.HookStore, idle codexIdle) (codexTerminal, bool) {
	holds := func(key, session string) (codexTerminal, bool) {
		record, ok := store.Read(key)
		return codexTerminal{key: key, session: session, pid: record.PID}, ok && record.PID > 1 && record.Conversation == idle.conversation
	}
	if idle.native != "" {
		key := activity.NativeKey(idle.native)
		return holds(key, key)
	}
	panes, _ := activity.ListPanes(ctx, sys.ResolveBinary("tmux", ""))
	for _, pane := range panes {
		if pane.Session != idle.tmux || pane.Dead {
			continue
		}
		session := activity.SessionKeyIn(pane.Key(), &protocol.LocalSession{Backend: "tmux", TmuxID: &pane.Session})
		if found, ok := holds(pane.Key(), session); ok {
			return found, true
		}
	}
	return codexTerminal{}, false
}

func (a *Agent) watchCodexQueue(ctx context.Context) {
	if a.activity == nil || a.activityHookDir == "" {
		return
	}
	a.passCodexQueue(ctx, a.newCodexQueue(), codexQueueEvery)
}

// passCodexQueue looks at the idle sessions every so often, and at once when wakeCodexQueue
// says so. One goroutine does both, so two passes never run at once.
func (a *Agent) passCodexQueue(ctx context.Context, queue *codexQueue, every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-a.codexWake:
		}
		for _, idle := range a.typed.idleCodex() {
			queue.tell(ctx, idle)
		}
	}
}

// wakeCodexQueue is told of each heartbeat that reached the socket. The first one after a
// welcome asks for a pass: the look at the sessions is fresh then, and the server is back.
// It never waits, and one wake at most is pending.
func (a *Agent) wakeCodexQueue() {
	if !a.codexDue.CompareAndSwap(true, false) {
		return
	}
	select {
	case a.codexWake <- struct{}{}:
	default:
	}
}

var codexVersion = regexp.MustCompile(`\d+\.\d+\.\d+`)

// tell asks for one idle session's notes and queues pdmux's sentence when it is to hear of
// one. What fails leaves the note unread, for pdmux to type its sentence.
func (q *codexQueue) tell(ctx context.Context, idle codexIdle) {
	conn, now := q.conn(), q.now()
	if q.unsaid == conn+1 {
		return
	}
	at, ok := q.at(ctx, idle)
	// ⚠ BEFORE THE QUESTION TOO: a Codex that holds its queue is typed to by pdmux, at once.
	if !ok || q.held(idle, at) {
		return
	}
	// A "may not" was that connection's server's: another one is asked again.
	said, refused := q.refused[at.session]
	if now.Before(q.rests[at.session]) && (!refused || said == conn) {
		return
	}
	delete(q.rests, at.session)
	delete(q.refused, at.session)
	program := q.codexAt(at.pid)
	home, known := q.env(at.pid, codexHome)
	// Without its CODEX_HOME the words could go to another Codex home, where nobody hears them.
	if program == "" || !known || home != "" && !filepath.IsAbs(home) {
		return
	}
	// ⚠ BEFORE THE QUESTION: where the server is asked it leaves the telling to the asker (note-wake.ts).
	if !q.takesQueue(ctx, home, program) {
		q.rests[at.session] = now.Add(codexQueueOff)
		return
	}
	// The terminal may have left the conversation (`/new`), which Codex names only with its
	// first prompt.
	if !q.shows(ctx, idle, at) {
		return
	}
	// One asks and wakes for each session: not beside a waiter of another CLI there (cli/hook_wait.go).
	free, ok := q.store.HoldAsk(at.session)
	if !ok {
		return
	}
	defer free()
	session, ok, _ := q.find(ctx, at.pid)
	if !ok {
		return
	}
	unread, limit := true, 0
	answer := q.ask(ctx, local.Request{Op: "noteList", NoteList: &protocol.LocalNoteList{UnreadOnly: &unread, Limit: &limit}}, session)
	if answer.Code != local.CodeOK || answer.NoteList == nil {
		return
	}
	on, known := q.wakes(answer)
	if !known {
		q.unsaid = conn + 1
		return
	}
	if !on {
		q.rests[at.session] = now.Add(codexQueueOff)
		if q.refused == nil {
			q.refused = map[string]uint64{}
		}
		q.refused[at.session] = conn
		return
	}
	found := activity.NoteMark{Unread: answer.NoteList.Unread, KnownAt: now.UnixMilli()}
	if newestAt := answer.NoteList.NewestAt; newestAt != nil {
		if newest, err := time.Parse(time.RFC3339, *newestAt); err == nil {
			found.NewestAt = newest.UnixMilli()
		}
	}
	// The conversation may have been left (`/new`) since: asking takes a while.
	if still, ok := q.at(ctx, idle); !ok || still != at || !q.shows(ctx, idle, at) {
		return
	}
	if tell, _ := q.store.TellByWake(at.session, found, idle.humanAt*1000, q.now()); !tell {
		return
	}
	// It arrives as a prompt: the agent's, not a person's.
	done := q.own(at.key)
	defer done()
	if _, err := q.run(ctx, home, program, "queue", "--thread", idle.conversation, "--message", local.NoteSentence(found.Unread, q.command)); err != nil {
		q.rests[at.session] = q.now().Add(codexQueueFailed)
		q.logger.Warn("Codex did not take the word that notes wait", log.F("error", err))
	}
}

// held is whether Codex holds its queue: it does after a turn the person stopped (0.180.0),
// until their next prompt.
//
// ⚠ A DRAFT HIDES HOW THE TURN ENDED, so it is remembered until the hooks say something new.
func (q *codexQueue) held(idle codexIdle, at codexTerminal) bool {
	record, ok := q.store.Read(at.key)
	if !ok {
		return false
	}
	if idle.seen != nil && idle.seen.Ended != nil && *idle.seen.Ended == activity.EndedInterrupt {
		if q.stopped == nil || len(q.stopped) >= 1024 {
			q.stopped = map[string]int64{}
		}
		q.stopped[at.session] = record.At
	}
	when, ok := q.stopped[at.session]
	return ok && when == record.At
}

// codexAt is the program of the Codex that runs as pid, "" when that is none or it is not
// known where it is. Started by its bare name, argv says nothing of the place.
func (q *codexQueue) codexAt(pid int) string {
	argv := q.argv(pid)
	if len(argv) == 0 || filepath.Base(argv[0]) != "codex" {
		return ""
	}
	for _, path := range []string{q.program(pid), argv[0]} {
		if filepath.IsAbs(path) && filepath.Base(path) == "codex" {
			return path
		}
	}
	return ""
}

// takesQueue is whether the Codex at program is new enough. It is asked once for each file.
func (q *codexQueue) takesQueue(ctx context.Context, home, program string) bool {
	file := program
	if info, err := os.Stat(program); err == nil {
		file += "\x00" + info.ModTime().String()
	}
	version, ok := q.versions[file]
	if !ok {
		said, err := q.run(ctx, home, program, "--version")
		if err != nil {
			return false
		}
		version = codexVersion.FindString(said)
		q.versions[file] = version
	}
	order, ok := semver.CompareStrings(version, codexQueueSince)
	return ok && order >= 0
}
