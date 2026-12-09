package activity

import (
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

// screenReuse is how long a screen verdict stands while the session reports
// no output, no typing and no cursor move — the facts that would change it.
const screenReuse = 30 * time.Second

// Options configures an Observer. A zero value observes the real host.
type Options struct {
	Profiles []Profile
	Snapshot func() (Table, bool)
	Hooks    *HookStore
	Now      func() time.Time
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
}

type remembered struct {
	state, profile string
	since          time.Time
	seen           time.Time
	// The screen verdict and the facts it was read under.
	revision  string
	verdict   ScreenVerdict
	verdictAt time.Time
	aiPID     int
	model     string
	effort    string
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
	return o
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
func (p *Pass) End() {
	p.o.mu.Lock()
	defer p.o.mu.Unlock()
	for key, memory := range p.o.memory {
		if p.at.Sub(memory.seen) > forgetAfter {
			delete(p.o.memory, key)
		}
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
	switch {
	case matched:
		program = profile.ID
		state, source, model, effort = p.judgeAI(target, profile, aiPID, members)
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
	activity.HumanInputAt = seconds(target.HumanInputAt)
	if model != "" {
		activity.Model = &model
	}
	if effort != "" {
		activity.Effort = &effort
	}
	return activity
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

// judgeAI reads an AI CLI's state.
//
// THE SCREEN WINS WHEN IT RECOGNISES ITSELF. A hook reports events, and an
// event can be missed — an interrupted turn sends no Stop, so the last hook
// still says busy at an idle prompt. A screen shows the present. The hook
// decides when the screen is unreadable or unrecognised, and fills in the model
// when the screen no longer shows it.
func (p *Pass) judgeAI(target Target, profile Profile, aiPID int, members []Proc) (state, source, model, effort string) {
	var hook *HookRecord
	if p.o.hooks != nil {
		if record, ok := p.o.hooks.Read(target.Key); ok && memberPID(members, record.PID) {
			hook = &record
		}
	}

	p.o.mu.Lock()
	memory := p.o.memory[target.Key]
	var cached *ScreenVerdict
	if memory != nil && reusable(memory, target, aiPID, hook, p.at) {
		verdict := memory.verdict
		cached = &verdict
	}
	p.o.mu.Unlock()

	var verdict ScreenVerdict
	switch {
	case cached != nil:
		verdict = *cached
	case target.Screen != nil:
		if screen, ok := target.Screen(); ok {
			verdict = ReadScreen(profile, screen)
		}
	}

	switch {
	case verdict.State != "":
		state, source = verdict.State, SourceScreen
	case hook != nil:
		state, source = hook.State, SourceHook
	default:
		state, source = StateUnknown, SourceProcess
	}

	p.o.mu.Lock()
	defer p.o.mu.Unlock()
	memory = p.o.memory[target.Key]
	if memory == nil {
		memory = &remembered{}
		p.o.memory[target.Key] = memory
	}
	if memory.aiPID != aiPID {
		// Another run of the CLI: what the last one showed no longer applies.
		memory.model, memory.effort = "", ""
	}
	memory.aiPID = aiPID
	if cached == nil {
		memory.revision, memory.verdict, memory.verdictAt = target.Revision, verdict, p.at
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
	return state, source, model, effort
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
