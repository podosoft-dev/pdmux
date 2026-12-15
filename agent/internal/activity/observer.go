package activity

import (
	"os"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// shells are the programs that mean "a prompt with nothing running" when they
// own the terminal.
var shells = map[string]bool{
	"bash": true, "zsh": true, "fish": true, "sh": true, "dash": true, "ksh": true, "mksh": true,
	"tcsh": true, "csh": true, "nu": true, "elvish": true, "xonsh": true, "pwsh": true, "ash": true,
}

// forgetAfter drops what the observer remembers of a session it has not seen.
const forgetAfter = 10 * time.Minute

// ownPromptMargin is how far outside the agent's own submitting a prompt the
// hooks report has to be to count as a person's.
const ownPromptMargin = 2 * time.Second

// ownWindowsMax bounds the windows remembered per terminal.
const ownWindowsMax = 32

// waitingGrace is how long the CLI's input box has to stand, idle, before it
// ends a turn whose hook says a question is open. The question's dialog takes
// the box's place while it is open (inputRow).
const waitingGrace = 3 * time.Second

// quietTurnEnd is how long a screen that reads idle must stay unchanged before
// it ends a turn whose hook says it runs. See judgeAI.
const quietTurnEnd = 90 * time.Second

// screenReuse is how long a screen verdict stands while the session reports
// no output, no typing and no cursor move — the facts that would change it.
const screenReuse = 30 * time.Second

// Options configures an Observer. A zero value observes the real host.
type Options struct {
	Profiles []Profile
	Snapshot func() (Table, bool)
	Hooks    *HookStore
	Now      func() time.Time
	// TranscriptRoots are where a prompt's row may be read (transcript.go); nil
	// is TranscriptRoots().
	TranscriptRoots []string
}

// Observer judges sessions pass by pass. It remembers when each session entered
// its state, and the last screen verdict while nothing on the screen moved.
type Observer struct {
	// profiles change when the server sends its own (SetProfiles); every reader
	// takes the slice once, under profilesMu, and keeps that one for its pass.
	profilesMu sync.RWMutex
	profiles   []Profile
	snapshot   func() (Table, bool)
	hooks      *HookStore
	now        func() time.Time
	mu         sync.Mutex
	memory     map[string]*remembered
	// started is when this observer began: a prompt the hooks report from
	// before it is not news.
	started time.Time
	// own are the windows in which a dispatch submitted a prompt itself, per
	// terminal key, so the hook that reports that prompt is not read as a
	// person's.
	own map[string][]window
	// launches are the screens dispatches started a program on, per terminal
	// key: their rows are not the program's (stale.go).
	launches map[string]*launchMark
	// prunedAt is when the tool records last lost the files nobody wrote for a day.
	prunedAt time.Time
	// servers is the tmux server last seen on each socket (TmuxServer).
	servers map[string]string
	// typed is when a person last typed into each tmux session through a pdmux
	// viewer, Unix milliseconds by session `$id` (TmuxTyped).
	typed map[string]int64
	// answers judges keys typed while the CLI asks its own question (answer.go), by tmux `$id`.
	answers map[string]*answerBook
	// lookingAll: a look at every session began then and runs (answer.go).
	lookingAll time.Time
	// roots are the folders a transcript is read in, by reader; rows the
	// verdict on each prompt's row per terminal key and prompt id (promptRow),
	// under rowsMu.
	roots  []string
	reader *transcriptReader
	// transcripts says which transcript paths may be reported (conversationOf).
	transcripts *transcriptChecks
	rowsMu      sync.Mutex
	rows        map[string]map[string]rowEntry
}

// rowEntry is what a prompt's row says; until is when a pending verdict stops
// waiting for the row.
type rowEntry struct {
	verdict rowVerdict
	until   time.Time
}

type window struct{ from, to time.Time }

type remembered struct {
	state, profile string
	since          time.Time
	seen           time.Time
	// The screen verdict and the facts it was read under.
	revision  string
	verdict   ScreenVerdict
	verdictAt time.Time
	// notice is whether that screen showed the CLI's interrupt notice last
	// (interruptedOnScreen), and box whether it showed the CLI's input box
	// (inputRow).
	notice, box bool
	// changed is the first pass that saw the target's current Revision.
	changed time.Time
	// boxFrom is the first pass that saw the input box, idle, while the hook
	// said a question was open; zero when the last pass did not.
	boxFrom time.Time
	aiPID   int
	model   string
	effort  string
	// pressedAt is when a dispatch last pressed keys here: the interrupt key,
	// or the keys of an answer.
	pressedAt time.Time
	// person is the latest prompt of this run of the CLI that counts as a
	// person's: a later one held for its row, or one the row says the CLI
	// submitted, leaves it standing.
	person personPrompt
}

// personPrompt is a person's prompt: when (Unix milliseconds), the tag it began
// with and the origin its row gave.
type personPrompt struct {
	at          int64
	tag, origin string
}

// NewObserver builds an Observer.
func NewObserver(options Options) *Observer {
	o := &Observer{profiles: options.Profiles, snapshot: options.Snapshot, hooks: options.Hooks, now: options.Now, memory: make(map[string]*remembered)}
	if o.profiles == nil {
		o.profiles = Builtin()
	}
	if o.snapshot == nil {
		o.snapshot = Snapshot
	}
	if o.now == nil {
		o.now = time.Now
	}
	o.started = o.now()
	o.own = make(map[string][]window)
	o.launches = make(map[string]*launchMark)
	o.servers = make(map[string]string)
	o.typed = make(map[string]int64)
	o.rows = make(map[string]map[string]rowEntry)
	o.reader = newTranscriptReader()
	o.transcripts = newTranscriptChecks()
	o.roots = options.TranscriptRoots
	if o.roots == nil {
		o.roots = TranscriptRoots()
	}
	return o
}

// promptRows are what the CLI's transcript says about each prompt the hook
// record holds (transcript.go), by prompt id: read once each is there, and
// kept until the record no longer holds the prompt. A prompt with nothing to
// read (another CLI, an older hook) is rowAbsent: the tag rule decides, with no
// wait. So is one the record dropped before its row was read.
func (o *Observer) promptRows(key string, hook *HookRecord, at time.Time) map[string]rowVerdict {
	marks := hook.Prompts()
	verdicts := make(map[string]rowVerdict, len(marks))
	o.rowsMu.Lock()
	cached := o.rows[key]
	o.rowsMu.Unlock()
	kept := make(map[string]rowEntry, len(marks))
	for i, mark := range marks {
		if mark.ID == "" || mark.Transcript == "" {
			continue
		}
		entry, ok := cached[mark.ID]
		switch {
		case ok && entry.verdict.state != rowPending:
		case i == 0 && hook.Dropped != nil:
			entry = rowEntry{verdict: rowVerdict{state: rowAbsent}}
		case mark.At <= o.started.UnixMilli():
			continue
		default:
			entry = rowEntry{verdict: o.readRow(mark, at), until: time.UnixMilli(mark.At).Add(rowWait)}
		}
		verdicts[mark.ID], kept[mark.ID] = entry.verdict, entry
	}
	o.rowsMu.Lock()
	if len(kept) > 0 {
		o.rows[key] = kept
	} else {
		delete(o.rows, key)
	}
	o.rowsMu.Unlock()
	return verdicts
}

// readRow reads one prompt's row; past rowWait a row still not there is absent.
func (o *Observer) readRow(mark PromptMark, at time.Time) rowVerdict {
	origin, found, readable := o.reader.read(mark.Transcript, mark.ID, o.roots)
	switch {
	case found:
		return rowVerdict{state: rowRead, origin: origin}
	case !readable || at.Sub(time.UnixMilli(mark.At)) >= rowWait:
		return rowVerdict{state: rowAbsent}
	}
	return rowVerdict{state: rowPending}
}

// rowOf is the verdict on a mark's row: absent for a mark with none to read.
func rowOf(verdicts map[string]rowVerdict, mark PromptMark) rowVerdict {
	if verdict, ok := verdicts[mark.ID]; ok && mark.ID != "" {
		return verdict
	}
	return rowVerdict{state: rowAbsent}
}

// RowsDue is when the next pass is owed to a prompt held for its row: the
// earliest end of a wait, which may have passed already (a pass that began
// before it and ended after). A wait that ended before since, when the last
// pass began, had that pass: still held, its terminal is one no pass sees any
// more, and it asks for nothing.
func (o *Observer) RowsDue(since time.Time) (time.Time, bool) {
	var due time.Time
	o.rowsMu.Lock()
	defer o.rowsMu.Unlock()
	for _, prompts := range o.rows {
		for _, entry := range prompts {
			if entry.verdict.state != rowPending || entry.until.Before(since) {
				continue
			}
			if due.IsZero() || entry.until.Before(due) {
				due = entry.until
			}
		}
	}
	return due, !due.IsZero()
}

// TmuxServer tells the observer which tmux server answers on socket now
// (ServerIdentity). The first time, and whenever it is another server than
// before, the records of every other server on that socket go: one socket has
// one server at a time, so their sessions no longer exist. Without this they
// stayed until nobody had written them for a day, and before the server was a
// part of the key, a new session took them over (TmuxKey).
func (o *Observer) TmuxServer(socket, server string) {
	if socket == "" || server == "" {
		return
	}
	o.mu.Lock()
	previous := o.servers[socket]
	known := previous == server
	o.servers[socket] = server
	if previous != "" && !known {
		// tmux numbers sessions from `$0` on every server: typing into the last
		// server's sessions says nothing about this one's.
		clear(o.typed)
	}
	o.mu.Unlock()
	if known || o.hooks == nil || privateDir(o.hooks.Dir) != nil {
		return
	}
	entries, err := os.ReadDir(o.hooks.Dir)
	if err != nil {
		return
	}
	ours, current := TmuxSocketPrefix(socket), TmuxKey(socket, server, "")
	records := ToolRecord{Dir: o.hooks.Dir}
	for _, entry := range entries {
		key, kind := "", ""
		for _, suffix := range []string{".tools", ".json", ".lock", lateSuffix} {
			if trimmed := strings.TrimSuffix(entry.Name(), suffix); trimmed != entry.Name() {
				key, kind = trimmed, suffix
				break
			}
		}
		if key == "" || !strings.HasPrefix(key, ours) || strings.HasPrefix(key, current) {
			continue
		}
		switch kind {
		case ".tools":
			_ = records.Remove(key)
		case ".json", lateSuffix:
			_ = o.hooks.Remove(key)
		default:
			// A hook's lock (HookStore.lock): nobody locks a gone server's terminal.
			if file, err := o.hooks.lockPath(key); err == nil {
				_ = os.Remove(file)
			}
		}
	}
}

// Profiles are the AI profiles this observer judges with.
func (o *Observer) Profiles() []Profile {
	o.profilesMu.RLock()
	defer o.profilesMu.RUnlock()
	return o.profiles
}

// SetProfiles replaces the AI profiles, for the server's (Merge); a pass or a
// dispatch already under way keeps the ones it started with.
func (o *Observer) SetProfiles(profiles []Profile) {
	o.profilesMu.Lock()
	defer o.profilesMu.Unlock()
	o.profiles = profiles
}

// HookDir is the directory hook records land in, "" when hooks are not read.
func (o *Observer) HookDir() string {
	if o.hooks == nil {
		return ""
	}
	return o.hooks.Dir
}

// OwnPrompt marks the start of a prompt the agent submits itself into the
// terminal key; the returned function marks its end. A prompt the hooks report
// within ownPromptMargin of such a window is the agent's, not a person's.
func (o *Observer) OwnPrompt(key string) (done func()) {
	o.mu.Lock()
	defer o.mu.Unlock()
	now := o.now()
	kept := o.own[key][:0:0]
	for _, w := range o.own[key] {
		if w.to.IsZero() || now.Sub(w.to) < forgetAfter {
			kept = append(kept, w)
		}
	}
	if len(kept) >= ownWindowsMax {
		kept = kept[len(kept)-ownWindowsMax+1:]
	}
	o.own[key] = append(kept, window{from: now})
	index := len(o.own[key]) - 1
	return func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		if windows := o.own[key]; index < len(windows) && windows[index].from.Equal(now) {
			windows[index].to = o.now()
		}
	}
}

// NoteInterrupt records that a dispatch pressed the interrupt key in the
// terminal key: an idle screen after it is an interrupted turn at once.
func (o *Observer) NoteInterrupt(key string) { o.notePressed(key) }

// NoteKeys records that a dispatch pressed an answer's keys in the terminal
// key. Keys that end the turn behave as the interrupt key does: an idle screen
// after them, while the hook still says the turn runs, is an ended turn at once.
//
// ⚠ A REJECTED PLAN FIRES NO HOOK. Measured with Claude Code 2.1.346: the keys
// that reject a plan bring back the idle prompt within 50 ms, and the hook
// still says waiting, with the plan as its ask, so the answer looked
// unanswered and text meant for the plan went in as a new prompt. Keys
// that answer and let the turn go on (an approval, a choice) drew the running
// turn at once, with no idle screen in between at 10 ms sampling.
func (o *Observer) NoteKeys(key string) { o.notePressed(key) }

func (o *Observer) notePressed(key string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	memory := o.memory[key]
	if memory == nil {
		memory = &remembered{}
		o.memory[key] = memory
	}
	memory.pressedAt = o.now()
}

// ownPrompt is whether atMs falls within ownPromptMargin of a window the agent
// submitted a prompt in. The caller holds o.mu.
func (o *Observer) ownPrompt(key string, atMs int64, now time.Time) bool {
	at := time.UnixMilli(atMs)
	for _, w := range o.own[key] {
		to := w.to
		if to.IsZero() {
			to = now
		}
		if !at.Before(w.from.Add(-ownPromptMargin)) && !at.After(to.Add(ownPromptMargin)) {
			return true
		}
	}
	return false
}

// TmuxTyped records that a person typed into the tmux session `$id` through a
// pdmux viewer, at atMs (Unix milliseconds). What counts as typing is
// session.Typing, the judgement the native engine stamps its own sessions with.
func (o *Observer) TmuxTyped(id string, atMs int64) {
	if id == "" {
		return
	}
	o.mu.Lock()
	o.typed[id] = max(o.typed[id], atMs)
	o.mu.Unlock()
}

// TmuxTypedAt is when a person last typed into the tmux session `$id` through a
// pdmux viewer, Unix milliseconds; 0 when nobody has.
func (o *Observer) TmuxTypedAt(id string) int64 {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.typed[id]
}

// KeepTmuxTyped forgets the typing of every tmux session not in live: a session
// that ended, whose `$id` a later session may take.
func (o *Observer) KeepTmuxTyped(live map[string]bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for id := range o.typed {
		if !live[id] {
			delete(o.typed, id)
		}
	}
}

// Target is one terminal to judge.
type Target struct {
	// Key names the terminal stably across passes; hook records use it too
	// (NativeKey, TmuxKey).
	Key string
	// ShellPID is the terminal's first process: a native session's shell, a
	// tmux pane's process.
	ShellPID int
	// ForegroundPgid is the terminal's foreground group when the session engine
	// reports it; 0 reads it from the process table.
	ForegroundPgid int
	// LastOutputAt and HumanInputAt are Unix milliseconds, 0 when unknown.
	LastOutputAt, HumanInputAt int64
	// Revision changes whenever the screen may have: a cached verdict is reused
	// only while it is the same. Empty never reuses.
	Revision string
	// RevisionSecond, when set, says Revision is a clock with one-second steps
	// (tmux's window activity): the screen can still change within that second
	// without changing Revision, so only a verdict read after it ended is reused.
	RevisionSecond int64
	// Screen reads the terminal's screen. It is called only for an AI CLI.
	Screen func() (Screen, bool)
}

// Pass is one heartbeat's observation, over one snapshot of the processes.
type Pass struct {
	o     *Observer
	table Table
	ok    bool
	at    time.Time
}

// Begin takes the process snapshot a pass judges every terminal against.
func (o *Observer) Begin() *Pass {
	table, ok := o.snapshot()
	return &Pass{o: o, table: table, ok: ok, at: o.now()}
}

// End forgets sessions not seen for a while.
func (p *Pass) End() { p.o.forget(p.at) }

// Forget is End for a pass with no sessions to judge: the sessions this
// observer saw are gone, and so, in time, are their records.
func (o *Observer) Forget() { o.forget(o.now()) }

func (o *Observer) forget(at time.Time) {
	var gone []string
	o.mu.Lock()
	for key, memory := range o.memory {
		if at.Sub(memory.seen) > forgetAfter {
			delete(o.memory, key)
			gone = append(gone, key)
		}
	}
	o.rowsMu.Lock()
	for _, key := range gone {
		delete(o.rows, key)
	}
	o.rowsMu.Unlock()
	for key, mark := range o.launches {
		// A launch whose program was never read: a start that failed.
		if !mark.used && at.Sub(mark.at) > forgetAfter {
			delete(o.launches, key)
		}
	}
	prune := at.Sub(o.prunedAt) > time.Hour
	if prune {
		o.prunedAt = at
	}
	o.mu.Unlock()
	if o.hooks == nil {
		return
	}
	// A terminal this observer saw and no longer sees is gone, and its tool
	// record with it. Only keys it saw: another agent on this host may watch
	// terminals this one never lists.
	records := ToolRecord{Dir: o.hooks.Dir}
	for _, key := range gone {
		_ = records.Remove(key)
	}
	if prune {
		records.Prune(at)
	}
}

// Observe judges one terminal. nil means this agent cannot say: the platform
// has no process table it reads, or the terminal's process is gone.
func (p *Pass) Observe(target Target) *protocol.MuxActivity {
	if !p.ok || target.ShellPID <= 0 {
		return nil
	}
	first, ok := p.table.Proc(target.ShellPID)
	if !ok {
		return nil
	}
	foreground := target.ForegroundPgid
	if foreground <= 0 {
		foreground = first.TPGID
	}
	if foreground <= 0 {
		return nil
	}
	members := p.table.Members(foreground)
	profile, aiPID, matched := p.findAI(members)

	var state, source, program, model, effort string
	var judged aiJudgement
	switch {
	case matched:
		program = profile.ID
		judged = p.judgeAI(target, profile, aiPID, members)
		state, source, model, effort = judged.state, judged.source, judged.model, judged.effort
	case foreground == first.PGID && shells[first.Comm]:
		state, source = StateShell, SourceProcess
	default:
		state, source = StateProgram, SourceProcess
		program = leaderName(foreground, members)
	}

	p.o.mu.Lock()
	memory := p.o.memory[target.Key]
	if memory == nil {
		memory = &remembered{}
		p.o.memory[target.Key] = memory
	}
	profileID := ""
	if matched {
		profileID = profile.ID
	}
	if state == StateShell {
		p.o.shellAgain(target.Key)
	}
	if memory.state != state || memory.profile != profileID || memory.since.IsZero() {
		memory.state, memory.profile, memory.since = state, profileID, p.at
	}
	memory.seen = p.at
	since := memory.since
	p.o.mu.Unlock()

	activity := &protocol.MuxActivity{State: state, Source: source}
	if matched {
		activity.Profile = &profileID
	}
	if program != "" {
		activity.Program = &program
	}
	sinceSeconds := since.Unix()
	activity.Since = &sinceSeconds
	activity.LastOutputAt = seconds(target.LastOutputAt)
	activity.HumanInputAt = seconds(max(target.HumanInputAt, judged.promptAt))
	activity.HumanInputBy = humanInputBy(target.HumanInputAt, judged)
	activity.Ask = judged.ask
	activity.Conversation = judged.conversation
	if judged.permissionMode != "" {
		mode := judged.permissionMode
		activity.PermissionMode = &mode
	}
	if judged.ended != "" {
		ended := judged.ended
		activity.Ended = &ended
	}
	if model != "" {
		activity.Model = &model
	}
	if effort != "" {
		activity.Effort = &effort
	}
	return activity
}

// FrontAI is the AI CLI a dispatch started in the terminal, as this pass sees
// it: the first member of the terminal's foreground group that an AI profile
// knows and that descends from the terminal's first process (a native
// session's shell, a tmux pane's process), so a program run from that shell.
// 0 when no such process is in front, or this pass cannot say.
func (p *Pass) FrontAI(target Target) int {
	if !p.ok || target.ShellPID <= 0 {
		return 0
	}
	first, ok := p.table.Proc(target.ShellPID)
	if !ok {
		return 0
	}
	foreground := target.ForegroundPgid
	if foreground <= 0 {
		foreground = first.TPGID
	}
	if foreground <= 0 {
		return 0
	}
	for _, member := range p.table.Members(foreground) {
		names := ProcessNames(member.Comm, p.table.Argv(member.PID))
		if _, known := Match(p.o.Profiles(), names); known && p.descends(member.PID, target.ShellPID) {
			return member.PID
		}
	}
	return 0
}

// descends says pid is a child of ancestor, or a child of one of its children.
func (p *Pass) descends(pid, ancestor int) bool {
	for range 64 {
		proc, ok := p.table.Proc(pid)
		if !ok || proc.PPID <= 0 || proc.PPID == pid {
			return false
		}
		if proc.PPID == ancestor {
			return true
		}
		pid = proc.PPID
	}
	return false
}

// findAI is the first member of the foreground group an AI profile knows.
func (p *Pass) findAI(members []Proc) (Profile, int, bool) {
	for _, member := range members {
		names := ProcessNames(member.Comm, p.table.Argv(member.PID))
		if profile, ok := Match(p.o.Profiles(), names); ok {
			return profile, member.PID, true
		}
	}
	return Profile{}, 0, false
}

// aiJudgement is what judgeAI concluded about an AI CLI.
type aiJudgement struct {
	// permissionMode is the mode the CLI's screen shows (ScreenVerdict).
	permissionMode               string
	state, source, model, effort string
	// ended is how the last turn ended, only while state is idle.
	ended string
	// ask is what the CLI asks, only while state is waiting.
	ask *protocol.MuxAsk
	// promptAt is a person's last prompt as the hooks report it, Unix
	// milliseconds; 0 when there is none to report. promptTag and promptOrigin
	// describe it (HookRecord).
	promptAt                int64
	promptTag, promptOrigin string
	// conversation is the CLI's current conversation as its hooks named it;
	// nil without a hook record of this process.
	conversation *protocol.MuxConversation
}

// conversationOf is the conversation a hook record names, nil when it names
// none. The record is this terminal's (its key) and this process's (its PID):
// two sessions of one name never share one. Its transcript path goes with it
// only when the agent may report it (reportableTranscript).
//
// ⚠ CHECKED AGAIN HERE, though the hook checked it: the record is a file in
// the agent's state folder, and a value the server refuses takes the whole
// heartbeat with it.
func (o *Observer) conversationOf(hook *HookRecord) *protocol.MuxConversation {
	if hook == nil || !conversationPattern.MatchString(hook.Conversation) {
		return nil
	}
	conversation := &protocol.MuxConversation{ID: hook.Conversation}
	if path := hook.ConversationTranscript; path != "" && o.transcripts.reportable(path, o.roots) {
		conversation.Transcript = &path
	}
	return conversation
}

// Where a person's latest input came from, as `muxActivity.humanInputBy.source`
// carries it.
const (
	// HumanKeys is a key typed through a pdmux viewer (session.Typing).
	HumanKeys = "keys"
	// HumanPrompt is a prompt submitted in the AI CLI, as its hooks reported it.
	HumanPrompt = "prompt"
)

// humanInputBy says what the latest of a terminal's typed keys (keysAt) and a
// person's prompt was; nil when neither is known. A prompt submitted with a key
// is stamped as that key first, so a prompt at or after it is the prompt.
func humanInputBy(keysAt int64, judged aiJudgement) *protocol.MuxHumanInput {
	switch {
	case judged.promptAt > 0 && judged.promptAt >= keysAt:
		by := &protocol.MuxHumanInput{Source: HumanPrompt}
		if judged.promptTag != "" {
			tag := judged.promptTag
			by.Tag = &tag
		}
		if judged.promptOrigin != "" {
			origin := judged.promptOrigin
			by.Origin = &origin
		}
		return by
	case keysAt > 0:
		return &protocol.MuxHumanInput{Source: HumanKeys}
	}
	return nil
}

// judgeAI reads an AI CLI's state.
//
// THE SCREEN WINS WHEN IT RECOGNISES ITSELF. A hook reports events, and an
// event can be missed — an interrupted turn sends no Stop, so the last hook
// still says busy at an idle prompt. A screen shows the present. The hook
// decides when the screen is unreadable or unrecognised, and fills in the model
// when the screen no longer shows it.
//
// ⚠ ONE EXCEPTION, FOR THE ENDING: AN IDLE-LOOKING SCREEN DOES NOT END A TURN
// THE HOOK SAYS RUNS. While the hook of a CLI whose hooks report every turn's
// end (Claude Code, Codex) says busy or waiting, an idle screen leaves the
// hook's state standing (source hook) until there is evidence the turn
// stopped: an idle event from the hook (Stop, StopFailure, Interrupt), the
// CLI's own interrupt notice as the last thing on screen
// (interruptedOnScreen), keys a dispatch pressed after the hook last spoke
// (NoteInterrupt, NoteKeys), and two that bound a turn whose end sent no hook
// (a CLI without the StopFailure and Interrupt events):
//
//   - hook waiting: the CLI's input box, idle, for waitingGrace. The open
//     dialog takes the box's place (inputRow), so the box means it closed.
//   - hook busy: a screen that reads idle and whose Revision has not moved for
//     quietTurnEnd, with no hook event in that time either; source quiet. A
//     running Claude Code redraws its spinner's timer every second: over a
//     four-minute turn at 50 columns with a background shell and a foreground
//     tool call, the longest unchanged stretch was 0.42 s, and tmux's window
//     activity moved at least every 1.2 s (2.1.346, 2026-12-14). Without a
//     Revision nothing is known about change, and the hook stands.
//
// All of these but the hook's own end event end it as `interrupt`.
//
// Measured with Claude Code 2.1.346 at 50 columns (2026-12-14): with a
// background shell running, the status line reads `· 1 shell · esc to i…` or
// `· 2 shells · esc to …`, the busy rule finds no `esc to interrupt`, and the
// prompt row below matches the idle rule, so a turn that was thinking or
// running a tool read idle. When idle won after three seconds, a working
// session was reported `ended: interrupt` and a workflow took its
// `interrupted` branch while the turn went on.
func (p *Pass) judgeAI(target Target, profile Profile, aiPID int, members []Proc) aiJudgement {
	var state, source, model, effort, ended string
	var hook *HookRecord
	if p.o.hooks != nil {
		if record, ok := p.o.hooks.Read(target.Key); ok && memberPID(members, record.PID) {
			hook = &record
		}
	}

	p.o.mu.Lock()
	memory := p.o.memory[target.Key]
	var cached *ScreenVerdict
	var cachedNotice, cachedBox bool
	if memory != nil && reusable(memory, target, aiPID, hook, p.at) {
		verdict := memory.verdict
		cached, cachedNotice, cachedBox = &verdict, memory.notice, memory.box
	}
	p.o.mu.Unlock()

	// The prompts' rows are read outside the lock: they are files.
	var rows map[string]rowVerdict
	if hook != nil {
		rows = p.o.promptRows(target.Key, hook, p.at)
	}

	var verdict ScreenVerdict
	var notice, box bool
	switch {
	case cached != nil:
		verdict, notice, box = *cached, cachedNotice, cachedBox
	case target.Screen != nil:
		if screen, ok := target.Screen(); ok {
			own := p.o.ownRows(target.Key, screen)
			verdict, notice, box = ReadScreen(profile, own), interruptedOnScreen(profile, own), inputRow(profile, own) >= 0
		}
	}

	p.o.mu.Lock()
	defer p.o.mu.Unlock()
	memory = p.o.memory[target.Key]
	if memory == nil {
		memory = &remembered{}
		p.o.memory[target.Key] = memory
	}

	if target.Revision == "" || target.Revision != memory.revision || memory.changed.IsZero() {
		memory.changed = p.at
	}
	waitingBox := verdict.State == StateIdle && box && hook != nil && hook.State == StateWaiting && turnRunning(hook)
	if !waitingBox || hook.At > memory.boxFrom.UnixMilli() {
		memory.boxFrom = time.Time{}
	}
	if waitingBox && memory.boxFrom.IsZero() {
		memory.boxFrom = p.at
	}

	switch {
	case verdict.State != "":
		state, source = verdict.State, SourceScreen
		if verdict.State != StateIdle || !turnRunning(hook) {
			break
		}
		pressed := !memory.pressedAt.IsZero() && memory.pressedAt.UnixMilli() >= hook.At
		quiet := hook.State == StateBusy && target.Revision != "" && p.at.Sub(memory.changed) >= quietTurnEnd &&
			p.at.Sub(time.UnixMilli(hook.At)) >= quietTurnEnd
		switch {
		case pressed || notice:
			ended = EndedInterrupt
		case waitingBox && p.at.Sub(memory.boxFrom) >= waitingGrace:
			ended = EndedInterrupt
		case quiet:
			ended, source = EndedInterrupt, SourceQuiet
		default:
			state, source = hook.State, SourceHook
		}
	case hook != nil:
		state, source = hook.State, SourceHook
	default:
		state, source = StateUnknown, SourceProcess
	}
	switch state {
	case StateIdle:
		if ended == "" && hook != nil && hook.State == StateIdle {
			ended = hook.Ended
		}
	case StateBusy:
		memory.pressedAt = time.Time{}
	}
	if state != StateIdle {
		ended = ""
	}
	var ask *protocol.MuxAsk
	if state == StateWaiting && hook != nil {
		ask = hook.Ask
	}
	if memory.aiPID != aiPID {
		// Another run of the CLI: what the last one showed no longer applies.
		memory.model, memory.effort, memory.person = "", "", personPrompt{}
	}
	// ⚠ A REPORTED PERSON'S INPUT CANNOT BE TAKEN BACK: a lease stops on it. So a
	// prompt waits for its row (rowPending) rather than being reported and then
	// found to be the CLI's own. Each prompt the record holds is judged by its
	// own row: the latest may be the CLI's, submitted before a person's row was
	// read, and must not hide the person's.
	if hook != nil {
		for _, mark := range hook.Prompts() {
			row := rowOf(rows, mark)
			if mark.At > max(p.o.started.UnixMilli(), memory.person.at) && !p.o.ownPrompt(target.Key, mark.At, p.at) && row.state != rowPending && row.person() {
				memory.person = personPrompt{at: mark.At, tag: mark.Tag, origin: row.origin}
			}
		}
	}
	var promptAt int64
	var promptTag, promptOrigin string
	if hook != nil {
		promptAt, promptTag, promptOrigin = memory.person.at, memory.person.tag, memory.person.origin
	}
	memory.aiPID = aiPID
	if cached == nil {
		memory.revision, memory.verdict, memory.verdictAt, memory.notice, memory.box = target.Revision, verdict, p.at, notice, box
	}
	model, effort = verdict.Model, verdict.Effort
	if model == "" && hook != nil {
		model = hook.Model
	}
	if effort == "" && hook != nil {
		effort = hook.Effort
	}
	if model == "" {
		model = memory.model
	}
	if effort == "" {
		effort = memory.effort
	}
	memory.model, memory.effort = model, effort
	return aiJudgement{permissionMode: verdict.PermissionMode, state: state, source: source, model: model, effort: effort, ended: ended, ask: ask, promptAt: promptAt, promptTag: promptTag, promptOrigin: promptOrigin, conversation: p.o.conversationOf(hook)}
}

// turnRunning is whether a hook of a CLI that reports every turn's end says a
// turn is still running.
func turnRunning(hook *HookRecord) bool {
	if hook == nil || hook.Adapter != "claude" && hook.Adapter != "codex" {
		return false
	}
	return hook.State == StateBusy || hook.State == StateWaiting
}

// reusable is whether the last screen verdict still describes the screen.
//
// ⚠ A REVISION IN WHOLE SECONDS IS NOT A REVISION WITHIN ONE. Measured on
// opencode in tmux: the permission dialog painted in the same second as the
// previous read, the window's activity second did not move, and the dialog sat
// on screen judged busy until the reuse window ran out — the program draws
// nothing more while it waits, so nothing else moved it either.
func reusable(memory *remembered, target Target, aiPID int, hook *HookRecord, now time.Time) bool {
	if target.Revision == "" || memory.revision != target.Revision || memory.aiPID != aiPID {
		return false
	}
	if now.Sub(memory.verdictAt) >= screenReuse {
		return false
	}
	if target.RevisionSecond > 0 && memory.verdictAt.Unix() <= target.RevisionSecond {
		return false
	}
	// The CLI said something after the screen was read: look again.
	return hook == nil || hook.At <= memory.verdictAt.UnixMilli()
}

func memberPID(members []Proc, pid int) bool {
	for _, member := range members {
		if member.PID == pid {
			return true
		}
	}
	return false
}

// leaderName names a foreground group by its leader, or by any member when the
// leader has exited.
func leaderName(pgid int, members []Proc) string {
	for _, member := range members {
		if member.PID == pgid {
			return member.Comm
		}
	}
	if len(members) > 0 {
		return members[0].Comm
	}
	return ""
}

func seconds(ms int64) *int64 {
	if ms <= 0 {
		return nil
	}
	value := ms / 1000
	return &value
}
