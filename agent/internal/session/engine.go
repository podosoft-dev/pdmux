package session

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/charmbracelet/x/ansi"
	"github.com/podosoft-dev/pdmux/agent/internal/vt"
)

var validName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

type Engine struct {
	mu       sync.Mutex
	spawn    Spawner
	sessions map[string]*running
	lastUsed time.Time
	stopping bool
	// closing is set once the helper itself is shutting down (a signal, the OS
	// going down). Sessions that end after it keep their restore entry: they did
	// not end, the machine did.
	closing bool
	restore *restoreStore
	// notices are what programs raised to get attention (notices.go).
	notices noticeRing
	// now and after are the clock the size-owner rules run on (owner.go);
	// tests replace them.
	now   func() time.Time
	after func(time.Duration, func()) (stop func() bool)
}

type running struct {
	titles     windowTitleFilter
	info       Info
	process    Process
	vt         *vt.Emulator
	cols, rows int
	views      map[*View]struct{}
	modes      map[ansi.Mode]bool
	dirty      bool
	sequence   int
	closed     bool
	queryDone  chan struct{}
	input      chan queuedInput
	inputDone  chan struct{}
	lastTrim   time.Time
	// terminated marks a session that must never come back: one that was terminated,
	// or whose shell had ended before the helper began to close (markClosing).
	terminated bool
	// restoredAt is when this session was reopened after a reboot; zero otherwise.
	restoredAt time.Time
	// owner is the viewer whose size the screen takes (owner.go). Nil while
	// nobody owns it; the screen then keeps the size it has.
	owner *View
	// ownedEver, vacantSince, holdUntil and settle decide when a viewer left
	// alone in the session becomes its owner (owner.go).
	ownedEver   bool
	vacantSince time.Time
	holdUntil   time.Time
	settle      func() bool
	settleRound uint64
	// outputSeq and inputSeq count program output and typed input (Activity).
	outputSeq, inputSeq   uint64
	lastOutput, lastInput time.Time
	// limiter and kitty are this session's notice rate and its unfinished
	// OSC 99 notifications (notices.go).
	limiter noticeLimiter
	kitty   kittyAssembler
	// user is the viewer a person last typed or pressed a mouse button in, and
	// usedAt when: what a program copies goes there (clipboard.go). Nil when the
	// last input was not a person's.
	user   *View
	usedAt time.Time
}

type queuedInput struct {
	data                string
	wheel, mouse, focus bool
	// guard and result belong to a `send`: the writer checks the guard again
	// right before writing and reports what it did.
	guard  *SendGuard
	result chan error
}

func (s *running) mouseTracking() bool {
	for _, number := range []int{9, 1000, 1002, 1003} {
		if s.modes[ansi.DECMode(number)] {
			return true
		}
	}
	return false
}

// Recheck at the PTY writer too: reports queued for a TUI must not reach the
// shell after the TUI has restored the normal screen and input modes.
func (s *running) acceptsInput(input queuedInput) bool {
	mouse := s.mouseTracking()
	if input.wheel && !s.vt.IsAltScreen() && !mouse {
		return false
	}
	if input.mouse && !mouse {
		return false
	}
	return !input.focus || s.modes[ansi.DECMode(1004)]
}

type View struct {
	engine           *Engine
	session          *running
	cols, rows, x, y int
	follow           bool
	// passive is a viewer no person sits at: it never owns the session.
	passive bool
	// owners is whether this viewer's agent asks to own with take. Without it
	// (agents before size owners) every resize is a take, as it used to be.
	owners      bool
	history     int
	last        []string
	historyRows []string
	pasting     bool
	// lastModes is the input modes this viewer was sent, "" before the first.
	lastModes string
	frames    chan Reply
	// clipboard is the newest text a program copied for this viewer (clipboard.go).
	clipboard chan string
	done      chan struct{}
	once      sync.Once
}

func NewEngine(spawn Factory) *Engine { return NewEngineWithSpawn(spawn.spawner()) }

// NewEngineWithSpawn is NewEngine for a spawner that sets per-session
// environment, such as PDMUX_SESSION_ID.
func NewEngineWithSpawn(spawn Spawner) *Engine {
	return &Engine{spawn: spawn, sessions: make(map[string]*running), lastUsed: time.Now(), notices: newNoticeRing(), now: time.Now, after: afterFunc}
}

// EnableRestore keeps root/restore.json for this engine under the boot bootID.
// An empty bootID leaves restore off — see openRestoreStore.
func (e *Engine) EnableRestore(root, bootID string, now func() time.Time) {
	store := openRestoreStore(root, bootID, now)
	e.mu.Lock()
	e.restore = store
	e.mu.Unlock()
}

// MarkClosing records that the helper is going down, before it kills anything.
func (e *Engine) MarkClosing() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.markClosing()
}

// markClosing is MarkClosing for callers that hold e.mu.
//
// ⚠ A SHELL CAN HAVE ENDED WITHOUT THE ENGINE HAVING HEARD OF IT. Its exit is told only
// after its last output, so a session can still be in the list here whose shell ended while
// the helper ran normally. It ended, not the machine: a restart must not bring it back.
func (e *Engine) markClosing() {
	if e.closing {
		return
	}
	e.closing = true
	for _, s := range e.sessions {
		if process, ok := s.process.(EndReader); ok && process.Ended() {
			s.terminated = true
		}
	}
}

// RefreshRestore copies each live session's size and, where the platform exposes
// it, current directory into its restore entry.
func (e *Engine) RefreshRestore() {
	e.mu.Lock()
	store := e.restore
	type snapshot struct {
		id, name   string
		pid        *int
		cols, rows int
	}
	live := make([]snapshot, 0, len(e.sessions))
	for _, s := range e.sessions {
		live = append(live, snapshot{id: s.info.ID, name: s.info.Name, pid: s.info.PID, cols: s.cols, rows: s.rows})
	}
	e.mu.Unlock()
	if store == nil {
		return
	}
	for _, s := range live {
		directory := processDirectory(s.pid)
		store.update(s.id, func(entry *RestoreEntry) {
			entry.Name, entry.Cols, entry.Rows = s.name, s.cols, s.rows
			if directory != "" {
				entry.Cwd = directory
			}
		})
	}
}

func (e *Engine) List() []Info { return e.list(false) }

// ListWithActivity is List with each session's Activity.
func (e *Engine) ListWithActivity() []Info { return e.list(true) }

func (e *Engine) list(activity bool) []Info {
	e.mu.Lock()
	defer e.mu.Unlock()
	result := make([]Info, 0, len(e.sessions))
	for _, s := range e.sessions {
		info := s.info
		info.Cols, info.Rows = s.cols, s.rows
		info.Attached = len(s.views)
		if activity {
			info.Activity = s.activity()
		}
		result = append(result, info)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result
}

// Rename changes only the name index. UUIDs, PTYs, viewers and history stay alive.
func (e *Engine) Rename(id, name string) (Info, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.sessions[id]
	if s == nil {
		return Info{}, fmt.Errorf("SESSION_NOT_FOUND")
	}
	if !validName.MatchString(name) {
		return Info{}, fmt.Errorf("INVALID_SESSION_NAME")
	}
	for _, other := range e.sessions {
		if other != s && other.info.Name == name {
			return Info{}, fmt.Errorf("SESSION_EXISTS")
		}
	}
	s.info.Name = name
	e.restore.update(id, func(entry *RestoreEntry) { entry.Name = name })
	info := s.info
	info.Cols, info.Rows, info.Attached = s.cols, s.rows, len(s.views)
	return info, nil
}

func (e *Engine) Idle(now time.Time) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.sessions) == 0 && now.Sub(e.lastUsed) >= IdleTimeout {
		e.stopping = true
	}
	return e.stopping
}

// StopIdle refuses shutdown while a program is running and prevents a concurrent
// attachment from starting a program after shutdown has been accepted.
func (e *Engine) StopIdle() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.sessions) != 0 {
		return fmt.Errorf("SESSION_ENGINE_BUSY")
	}
	e.stopping = true
	return nil
}

func (e *Engine) Open(request Request) (*View, Info, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	// A connection taken just before the closing can ask here after Close has ended the
	// shells and the record: a shell started now would be in neither.
	if e.stopping || e.closing {
		return nil, Info{}, fmt.Errorf("SESSION_ENGINE_STOPPING")
	}
	viewers := 0
	for _, existing := range e.sessions {
		viewers += len(existing.views)
	}
	if viewers >= MaxViewers {
		return nil, Info{}, fmt.Errorf("SESSION_VIEWER_LIMIT")
	}
	var s *running
	// A UUID that is not running may belong to a session the machine's restart
	// ended. Only then is it reopened, under the same UUID, so every pane and
	// every saved layout that points at it lands on the new shell.
	var restoring *RestoreEntry
	if request.ID != "" {
		s = e.sessions[request.ID]
		if s == nil {
			entry, ok := e.restore.restorable(request.ID)
			if !ok {
				return nil, Info{}, fmt.Errorf("SESSION_NOT_FOUND")
			}
			restoring = &entry
		}
	} else {
		for _, candidate := range e.sessions {
			if candidate.info.Name == request.Name {
				s = candidate
				break
			}
		}
	}
	restored, created := false, false
	if s == nil {
		id, name, directory := randomID(), request.Name, request.Directory
		switch {
		case restoring != nil:
			id, name, directory = restoring.UUID, freeName(restoring.Name, e.nameTaken), restoreDirectory(restoring.Cwd)
		case request.Action != "create" && request.Action != "ensure":
			return nil, Info{}, fmt.Errorf("SESSION_NOT_FOUND")
		case request.Restore && request.Action == "ensure":
			// The multiplexer session this name belonged to is gone. Start where a
			// native session of the same name last was, if one was recorded.
			if entry, ok := e.restore.restorableByName(request.Name); ok {
				directory = restoreDirectory(entry.Cwd)
				e.restore.forget(entry.UUID)
			}
		}
		if !validName.MatchString(name) {
			return nil, Info{}, fmt.Errorf("INVALID_SESSION_NAME")
		}
		if len(e.sessions) >= MaxSessions {
			return nil, Info{}, fmt.Errorf("SESSION_LIMIT")
		}
		cols, rows := dimensions(request.Cols, request.Rows)
		p, err := e.spawn(SpawnRequest{ID: id, Name: name, Cols: cols, Rows: rows, Directory: directory, Environment: request.Environment})
		if err != nil {
			return nil, Info{}, fmt.Errorf("SESSION_START_FAILED: %w", err)
		}
		e.restore.record(RestoreEntry{UUID: id, Name: name, Cwd: directory, Cols: cols, Rows: rows})
		restored, created = restoring != nil, true
		s = &running{info: Info{ID: id, Name: name, PID: p.Pid(), CreatedAt: e.now().Unix()}, process: p, vt: vt.NewEmulator(cols, rows), cols: cols, rows: rows, views: make(map[*View]struct{}), modes: make(map[ansi.Mode]bool), dirty: true, queryDone: make(chan struct{}), input: make(chan queuedInput, 64), inputDone: make(chan struct{})}
		s.vt.SetScrollbackSize(HistoryLines)
		s.vt.SetCallbacks(vt.Callbacks{
			// Runs inside the pump's write, under e.mu. A BEL that ends an OSC
			// string never gets here: the parser takes it as the terminator.
			Bell: func() { e.bell(s, time.Now()) },
			EnableMode: func(mode ansi.Mode) {
				switch mode {
				case ansi.DECMode(9), ansi.DECMode(1000), ansi.DECMode(1002), ansi.DECMode(1003):
					for _, number := range []int{9, 1000, 1002, 1003} {
						s.modes[ansi.DECMode(number)] = false
					}
				}
				s.modes[mode] = true
			},
			AltScreen: func(bool) {
				for v := range s.views {
					if v.follow {
						v.x, v.y = 0, 0
						v.last = nil
					}
				}
			},
			DisableMode: func(mode ansi.Mode) {
				switch mode {
				case ansi.DECMode(9), ansi.DECMode(1000), ansi.DECMode(1002), ansi.DECMode(1003):
					for _, number := range []int{9, 1000, 1002, 1003} {
						s.modes[ansi.DECMode(number)] = false
					}
				default:
					s.modes[mode] = false
				}
			},
		})
		e.sessions[s.info.ID] = s
		// One bounded writer prevents an application that stopped reading input
		// from blocking the engine lock or other sessions.
		go func() {
			for {
				select {
				case <-s.inputDone:
					return
				case data := <-s.input:
					e.mu.Lock()
					allowed := s.acceptsInput(data)
					var refused error
					if allowed && data.guard != nil {
						refused = s.guardHolds(*data.guard)
					}
					e.mu.Unlock()
					var written error
					if allowed && refused == nil {
						written = p.Write(data.data)
					}
					if data.result != nil {
						data.result <- errors.Join(refused, written)
					}
				}
			}
		}()
		// The VT responds to terminal queries even while every viewer is detached.
		go func() {
			defer close(s.queryDone)
			buffer := make([]byte, 4096)
			for {
				n, err := s.vt.Read(buffer)
				if n > 0 {
					select {
					case s.input <- queuedInput{data: string(buffer[:n])}:
					default: /* An unresponsive application cannot grow the reply queue. */
					}
				}
				if err != nil {
					return
				}
			}
		}()
		go e.pump(s)
	} else if request.Action == "create" {
		return nil, Info{}, fmt.Errorf("SESSION_EXISTS")
	}
	cols, rows := dimensions(request.Cols, request.Rows)
	v := &View{engine: e, session: s, cols: cols, rows: rows, follow: true, passive: request.Passive, owners: request.Owners, frames: make(chan Reply, 1), clipboard: make(chan string, 1), done: make(chan struct{})}
	s.views[v] = struct{}{}
	e.attached(s, v, created, request.Hold)
	e.render(s, v, true)
	e.lastUsed = time.Now()
	if restored {
		s.restoredAt = e.lastUsed
	}
	info := s.info
	// Every pane of a layout reattaches within moments of the agent's return, so
	// each of them is told; a viewer arriving long after is not.
	if !s.restoredAt.IsZero() && e.lastUsed.Sub(s.restoredAt) < restoredNoticeWindow {
		info.Restored = RestoredReboot
	}
	return v, info, nil
}

func (e *Engine) nameTaken(name string) bool {
	for _, s := range e.sessions {
		if s.info.Name == name {
			return true
		}
	}
	return false
}

func randomID() string {
	var bytes [16]byte
	_, _ = rand.Read(bytes[:])
	bytes[6] = bytes[6]&15 | 64
	bytes[8] = bytes[8]&63 | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", bytes[:4], bytes[4:6], bytes[6:8], bytes[8:10], bytes[10:])
}

func dimensions(cols, rows int) (int, int) { return max(1, min(1000, cols)), max(1, min(500, rows)) }

func (e *Engine) pump(s *running) {
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	output := s.process.Output()
	for {
		select {
		case data, ok := <-output:
			if !ok {
				code := <-s.process.Exit()
				e.mu.Lock()
				s.closed = true
				e.stopSettle(s)
				delete(e.sessions, s.info.ID)
				// Only a session alive when the machine went down may come back. A
				// shell that ended while this helper was running normally — its own
				// exit, a signal, or an explicit terminate — has ended for good.
				// Once the helper is closing (the OS is shutting it down) the shells
				// it kills keep their entries; a terminate never does.
				if s.terminated || !e.closing {
					e.restore.forget(s.info.ID)
				}
				for v := range s.views {
					e.render(s, v, true)
					final := Reply{}
					select {
					case final = <-v.frames:
					default:
					}
					final.Type = "exit"
					final.Code = code
					v.offer(final)
				}
				e.lastUsed = time.Now()
				e.mu.Unlock()
				// Stop the reply reader before VT.Close updates its closed flag.
				if pipe, ok := s.vt.InputPipe().(io.Closer); ok {
					_ = pipe.Close()
				}
				<-s.queryDone
				_ = s.vt.Close()
				close(s.inputDone)
				return
			}
			data = s.titles.filter(data)
			if captured := s.titles.take(); len(captured) > 0 {
				now := time.Now()
				e.mu.Lock()
				for _, osc := range captured {
					if osc.command != clipboardCommand {
						e.noticeOSC(s, osc, now)
					} else if text, ok := parseClipboard(osc.payload); ok {
						e.copied(s, text)
					}
				}
				e.mu.Unlock()
			}
			if len(data) == 0 {
				continue
			}
			e.mu.Lock()
			// Keep a reader anchored even when the bounded ring evicts old
			// lines: the push count says how many lines this write added. (It
			// used to find the newest line by address, which failed when that
			// line was blank and sent every reader to the oldest line.)
			before := s.vt.Scrollback().Pushed()
			_, _ = s.vt.Write(data)
			s.outputSeq++
			s.lastOutput = time.Now()
			added := int(s.vt.Scrollback().Pushed() - before)
			for v := range s.views {
				if v.history > 0 {
					v.history = min(s.vt.ScrollbackLen(), v.history+added)
				}
			}
			if !s.dirty {
				for v := range s.views {
					e.render(s, v, false)
				}
			}
			s.dirty = true
			e.mu.Unlock()
		case <-ticker.C:
			e.mu.Lock()
			if s.dirty {
				if time.Since(s.lastTrim) >= 100*time.Millisecond {
					trimHistory(s.vt)
					s.lastTrim = time.Now()
				}
				for v := range s.views {
					e.render(s, v, false)
				}
				s.dirty = false
			}
			e.mu.Unlock()
		}
	}
}

// resize sizes the screen to its owner. Without an owner the screen keeps the
// size it has: a viewer that only watches never resizes it (owner.go).
// Other viewers see a viewport of that screen.
func (e *Engine) resize(s *running) {
	if s.owner == nil || len(s.views) == 0 {
		return
	}
	cols, rows := s.owner.cols, s.owner.rows
	if cols == s.cols && rows == s.rows {
		return
	}
	s.cols, s.rows = cols, rows
	// The screen and its history are rewrapped to the new width. A viewer
	// reading the history keeps reading the same text: the row at the top of
	// its view is tracked through the rewrap. Its frozen rows stay as they
	// were until it scrolls, follows or resizes.
	length := s.vt.ScrollbackLen()
	var readers []*View
	var tops []int
	for v := range s.views {
		if v.history > 0 {
			readers = append(readers, v)
			tops = append(tops, length-v.history)
		}
	}
	moved := s.vt.ResizeTracking(cols, rows, tops)
	length = s.vt.ScrollbackLen()
	for i, v := range readers {
		v.history = max(0, min(length, length-moved[i]))
		if v.history == 0 {
			v.follow, v.historyRows = true, nil
		}
	}
	_ = s.process.Resize(cols, rows)
	for v := range s.views {
		v.last = nil
	}
	s.dirty = true
}

func (v *View) Frames() <-chan Reply  { return v.frames }
func (v *View) Done() <-chan struct{} { return v.done }
func (v *View) offer(reply Reply) {
	select {
	case v.frames <- reply:
	default:
		select {
		case <-v.frames:
		default:
		}
		v.frames <- reply
	}
}

// replies sends what the viewer is to be told until it ends: its program exits,
// the viewer closes, stop closes, or send fails.
func (v *View) replies(stop <-chan struct{}, send func(Reply) bool) {
	for {
		select {
		case <-stop:
			return
		case <-v.done:
			return
		case text := <-v.clipboard:
			if !send(Reply{Type: ReplyClipboard, Clipboard: text}) {
				return
			}
		case reply := <-v.frames:
			// A program may copy and exit at once: its last copy goes first.
			select {
			case text := <-v.clipboard:
				if !send(Reply{Type: ReplyClipboard, Clipboard: text}) {
					return
				}
			default:
			}
			if !send(reply) || reply.Type == "exit" || reply.Type == "error" {
				return
			}
		}
	}
}

// queue hands data to the PTY writer in pieces, each with what input says about it. Callers hold e.mu.
func (s *running) queue(data string, input queuedInput) error {
	if len(data) > 256<<10 {
		return fmt.Errorf("SESSION_INPUT_LIMIT")
	}
	for len(data) > 0 {
		end := min(4096, len(data))
		input.data = data[:end]
		select {
		case s.input <- input:
			data = data[end:]
		default:
			return fmt.Errorf("SESSION_INPUT_BUSY")
		}
	}
	return nil
}

func (v *View) Apply(r Request) error {
	e := v.engine
	e.mu.Lock()
	defer e.mu.Unlock()
	if v.session.closed {
		return io.EOF
	}
	select {
	case <-v.done:
		return io.EOF
	default:
	}
	switch r.Action {
	case "input":
		literal := v.pasting || strings.Contains(r.Data, "\x1b[200~")
		input := queuedInput{wheel: r.Source == "wheel", mouse: !literal && mouseOnly(r.Data), focus: !literal && (r.Data == "\x1b[I" || r.Data == "\x1b[O")}
		if v.history > 0 && (input.wheel || input.mouse || input.focus) {
			return nil
		}
		if !v.session.acceptsInput(input) {
			return nil
		}
		typed := Typing(r.Data, r.Source)
		if typed || !literal && r.Source != "wheel" && pointerUse(r.Data) {
			e.used(v.session, v)
		}
		if typed {
			v.session.inputSeq++
			v.session.lastInput = time.Now()
			// Typing makes the typist the owner (R1).
			e.own(v.session, v)
			wasHistory := v.history > 0
			v.follow = true
			v.history = 0
			v.historyRows = nil
			if wasHistory {
				v.last = nil
				e.render(v.session, v, true)
			}
		}
		data := r.Data
		if !v.pasting && mouseOnly(data) {
			data = v.session.translateMouse(data, v.x, v.y)
		}
		if start, end := strings.LastIndex(r.Data, "\x1b[200~"), strings.LastIndex(r.Data, "\x1b[201~"); start >= 0 || end >= 0 {
			v.pasting = start > end
		}
		return v.session.queue(data, input)
	case "mouse":
		// The same report as in an `input`, with the same rules: never typing, a
		// button somebody presses is a use, none from a viewer reading the history,
		// and none to a program that does not ask for the mouse. Inside a paste the
		// bytes would become part of the pasted text.
		input := queuedInput{mouse: true}
		if v.history > 0 || v.pasting || !ValidMouse(r.Button, r.X, r.Y) || !v.session.acceptsInput(input) {
			return nil
		}
		if buttonUse(r.Button) {
			e.used(v.session, v)
		}
		return v.session.queue(v.session.encodeMouse(r.Button, r.X+v.x, r.Y+v.y), input)
	case "resize":
		// A resize says how big this viewer is. It sizes the screen only for the
		// owner, or with take (R2, R3); anyone else gets a viewport of the screen.
		v.cols, v.rows = dimensions(r.Cols, r.Rows)
		v.historyRows = nil
		v.last = nil
		if r.Take || !v.owners {
			e.own(v.session, v)
		}
		e.resize(v.session)
	case "viewport":
		v.historyRows = nil
		v.follow = r.Follow
		v.x = r.X
		v.y = r.Y
		v.last = nil
		if r.Follow {
			v.history = 0
		}
	case "history":
		v.historyRows = nil
		v.history = max(0, min(v.session.vt.ScrollbackLen(), v.history+r.Y))
		v.last = nil
		v.follow = v.history == 0
	case "refresh":
		v.last, v.lastModes = nil, ""
	default:
		return fmt.Errorf("INVALID_SESSION_ACTION")
	}
	e.render(v.session, v, true)
	return nil
}

func (v *View) Close() {
	v.once.Do(func() {
		e := v.engine
		e.mu.Lock()
		delete(v.session.views, v)
		e.left(v.session, v)
		if v.session.user == v {
			v.session.user = nil
		}
		e.lastUsed = time.Now()
		close(v.done)
		e.mu.Unlock()
	})
}

func (e *Engine) Terminate(id string) error {
	e.mu.Lock()
	s := e.sessions[id]
	e.mu.Unlock()
	if s == nil {
		return fmt.Errorf("SESSION_NOT_FOUND")
	}
	e.mu.Lock()
	s.terminated = true
	e.mu.Unlock()
	s.process.Kill()
	return nil
}

// EndUntyped is Terminate for a session nobody has typed in; any other goes on and the
// answer is SESSION_TYPED. What counts is Activity.InputSeq: a person's input through a
// viewer moves it, automated input (Send) and what a terminal says by itself (Typing) do not.
//
// ⚠ ONE LOCK FOR THE LOOK AND THE END. View.Apply counts under the same lock, so whatever
// was typed before the end was decided is seen. A caller that compares a list with a
// Terminate after it loses what is typed in between.
func (e *Engine) EndUntyped(id string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.sessions[id]
	if s == nil {
		return fmt.Errorf("SESSION_NOT_FOUND")
	}
	if s.inputSeq != 0 {
		return fmt.Errorf("SESSION_TYPED")
	}
	s.terminated = true
	s.process.Kill()
	return nil
}

// activity reads the session's Activity. Callers hold e.mu.
func (s *running) activity() *Activity {
	cursor := s.vt.CursorPosition()
	a := &Activity{
		OutputSeq:      s.outputSeq,
		Scrolled:       s.vt.Scrollback().Pushed(),
		InputSeq:       s.inputSeq,
		LastOutputAt:   unixMilli(s.lastOutput),
		LastInputAt:    unixMilli(s.lastInput),
		Alternate:      s.vt.IsAltScreen(),
		CursorX:        cursor.X,
		CursorY:        cursor.Y,
		BracketedPaste: s.modes[ansi.DECMode(2004)],
	}
	for v := range s.views {
		a.Pasting = a.Pasting || v.pasting
	}
	if reader, ok := s.process.(ForegroundReader); ok {
		if pgid, ok := reader.ForegroundPgid(); ok {
			a.ForegroundPgid = pgid
		}
	}
	return a
}

func unixMilli(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixMilli()
}

// guardHolds is the send compare-and-set. Callers hold e.mu.
func (s *running) guardHolds(guard SendGuard) error {
	if s.closed || s.terminated {
		return fmt.Errorf("SESSION_NOT_FOUND")
	}
	for v := range s.views {
		if v.pasting {
			return fmt.Errorf("SEND_PASTE_IN_PROGRESS")
		}
	}
	if s.inputSeq != guard.InputSeq {
		return fmt.Errorf("SEND_INPUT_CHANGED")
	}
	if guard.OutputSeq != nil && s.outputSeq != *guard.OutputSeq {
		return fmt.Errorf("SEND_OUTPUT_CHANGED")
	}
	reader, ok := s.process.(ForegroundReader)
	if !ok || guard.Pgid <= 0 {
		return fmt.Errorf("SEND_FOREGROUND_UNKNOWN")
	}
	pgid, ok := reader.ForegroundPgid()
	if !ok {
		return fmt.Errorf("SEND_FOREGROUND_UNKNOWN")
	}
	if pgid != guard.Pgid {
		return fmt.Errorf("SEND_FOREGROUND_CHANGED")
	}
	return nil
}

// KeyBytes are the keys a `send` without paste may write, by the name the
// contract gives them (`DISPATCH_KEYS`), as the bytes an xterm-style terminal
// sends for each in its normal cursor mode. Send turns the four cursor keys
// into their application-mode form when the program asked for that (DECCKM).
var KeyBytes = map[string]string{
	"enter": "\r", "escape": "\x1b", "tab": "\t", "backtab": "\x1b[Z",
	"up": "\x1b[A", "down": "\x1b[B", "right": "\x1b[C", "left": "\x1b[D",
	"space": " ", "backspace": "\x7f", "ctrl-c": "\x03",
	"0": "0", "1": "1", "2": "2", "3": "3", "4": "4", "5": "5", "6": "6", "7": "7", "8": "8", "9": "9",
	"y": "y", "n": "n",
}

// knownKey is whether data is exactly one key of KeyBytes.
func knownKey(data string) bool {
	for _, bytes := range KeyBytes {
		if data == bytes {
			return true
		}
	}
	return false
}

// CheckSendText checks what a `send` may write, and returns it as it is written. A paste is printable text and line
// breaks, sent the way a terminal sends a paste: each line break as a carriage
// return. A key is one the helper knows by its bytes (KeyBytes), one per send.
func CheckSendText(data string, paste bool) (string, error) {
	if !paste {
		if !knownKey(data) {
			return "", fmt.Errorf("SEND_INVALID_KEY")
		}
		return data, nil
	}
	if data == "" {
		return "", fmt.Errorf("SEND_EMPTY")
	}
	if len(data) > MaxSendBytes {
		return "", fmt.Errorf("SEND_TOO_LONG")
	}
	if !utf8.ValidString(data) {
		return "", fmt.Errorf("SEND_INVALID_TEXT")
	}
	for _, r := range data {
		if (r < 0x20 && r != '\n' && r != '\t') || r == 0x7f || (r >= 0x80 && r < 0xa0) {
			return "", fmt.Errorf("SEND_INVALID_TEXT")
		}
	}
	return strings.ReplaceAll(data, "\n", "\r"), nil
}

// Send writes automated input when the session still is what the caller judged
// (SendGuard), and waits for the writer to say whether it did. It is not a
// viewer's typing: InputSeq does not move, so a person's typing stays
// distinguishable from it.
func (e *Engine) Send(id, data string, guard *SendGuard) (Info, error) {
	if guard == nil {
		return Info{}, fmt.Errorf("SEND_INVALID")
	}
	text, err := CheckSendText(data, guard.Paste)
	if err != nil {
		return Info{}, err
	}
	e.mu.Lock()
	s := e.sessions[id]
	if s == nil {
		e.mu.Unlock()
		return Info{}, fmt.Errorf("SESSION_NOT_FOUND")
	}
	if err := s.guardHolds(*guard); err != nil {
		e.mu.Unlock()
		return Info{}, err
	}
	if !guard.Paste && s.modes[ansi.DECMode(1)] && len(text) == 3 && strings.HasPrefix(text, "\x1b[") && strings.ContainsAny(text[2:], "ABCD") {
		// Application cursor keys: what a terminal sends while the program asks for them.
		text = "\x1bO" + text[2:]
	}
	if guard.Paste {
		if s.modes[ansi.DECMode(2004)] {
			text = "\x1b[200~" + text + "\x1b[201~"
		} else if strings.Contains(text, "\r") {
			// Unmarked, every line break would submit a line of its own.
			e.mu.Unlock()
			return Info{}, fmt.Errorf("SEND_MULTILINE_UNMARKED")
		}
	}
	result := make(chan error, 1)
	select {
	case s.input <- queuedInput{data: text, guard: guard, result: result}:
	default:
		e.mu.Unlock()
		return Info{}, fmt.Errorf("SESSION_INPUT_BUSY")
	}
	// What the program copies in answer to this is no person's copy.
	e.used(s, nil)
	e.mu.Unlock()
	select {
	case err := <-result:
		if err != nil {
			return Info{}, err
		}
	case <-time.After(5 * time.Second):
		// The program stopped reading its input. The text may still be written
		// later, which the caller must treat as an unknown outcome, not a refusal.
		return Info{}, fmt.Errorf("SEND_TIMEOUT")
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	info := s.info
	info.Cols, info.Rows = s.cols, s.rows
	info.Attached = len(s.views)
	info.Activity = s.activity()
	return info, nil
}

// Tail is the session's screen as plain text, one string per row with trailing
// blanks trimmed, and its Activity — what the agent reads to tell a prompt that
// is waiting from one that is working. Plain text because the agent matches
// words, and styles would make every rule a regular expression over escapes.
//
// drawn is the cursor's row with its attributes, and the row above and the one
// below it, as far as the screen has them: how the CLI draws the text in its
// input box says whether that text is its own hint.
func (e *Engine) Tail(id string) (info Info, lines, drawn []string, err error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.sessions[id]
	if s == nil {
		return Info{}, nil, nil, fmt.Errorf("SESSION_NOT_FOUND")
	}
	info = s.info
	info.Cols, info.Rows = s.cols, s.rows
	info.Attached = len(s.views)
	info.Activity = s.activity()
	lines = make([]string, 0, s.rows)
	for y := 0; y < s.vt.Height(); y++ {
		lines = append(lines, plainRow(s.vt, y))
		if at := y - info.Activity.CursorY; at >= -1 && at <= 1 {
			drawn = append(drawn, renderRow(s.vt, 0, y, s.cols))
		}
	}
	return info, lines, drawn, nil
}

func (e *Engine) History(id string) ([]string, bool, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.sessions[id]
	if s == nil {
		return nil, false, fmt.Errorf("SESSION_NOT_FOUND")
	}
	lines := []string{}
	if !s.vt.IsAltScreen() {
		// The lines the program wrote: rows a long line wrapped onto are
		// joined, so copying from the history gives the line as it was.
		for _, line := range s.vt.LogicalLines() {
			lines = append(lines, renderCells(line))
		}
		return lines, false, nil
	}
	for y := 0; y < s.rows; y++ {
		lines = append(lines, renderRow(s.vt, 0, y, s.cols))
	}
	return lines, true, nil
}
