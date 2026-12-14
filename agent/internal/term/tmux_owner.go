package term

import (
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// One size owner per tmux session, the rules the native engine keeps
// (session/owner.go), kept here by the agent because tmux cannot.
//
// tmux sizes a window to its clients by its window-size policy, and every
// policy moves the size on something R4 says must not move it: `latest` on
// attach, a key, a wheel or a focus report from any client; `largest` and
// `smallest` whenever a client comes or goes. Measured on tmux 3.4. The one
// thing that does not follow the clients is a window pinned with
// resize-window (window-size `manual`), so the agent pins every window of the
// session before a pdmux client attaches and from then on sizes them itself:
// to the owner's size, when the owner changes or resizes, and to nothing else.
// A pinned window shown on a smaller client is cropped to follow the cursor;
// on a larger one it sits at the top left.
//
// So while a pdmux viewer is attached, a person's own tmux client attached to
// the same session is passive: it neither owns nor sizes the windows. After the
// last pdmux viewer leaves, and the grace after it, each window gets its own
// policy back (window_size.go).
//
// tmux before 2.9 has no resize-window and keeps the previous policy: the
// window follows its largest client (WithWindowPolicy). So does a tmux whose
// resize-window fails, from that moment on.

// tmuxVersionPattern reads the X.Y of a `tmux -V` version.
var tmuxVersionPattern = regexp.MustCompile(`^([0-9]+)\.([0-9]+)`)

// tmuxModern is whether `tmux -V` names a tmux with resize-window (2.9 and
// later). A build that is not numbered (`next-3.6`, `openbsd-7.4`) is a recent
// one; no answer at all is not.
func tmuxModern(output string) bool {
	fields := strings.Fields(output)
	if len(fields) < 2 {
		return false
	}
	match := tmuxVersionPattern.FindStringSubmatch(fields[1])
	if match == nil {
		return true
	}
	major, _ := strconv.Atoi(match[1])
	minor, _ := strconv.Atoi(match[2])
	return major > 2 || major == 2 && minor >= 9
}

// tmuxOwnersOn is whether this agent sizes tmux sessions by size owner.
func (m *Manager) tmuxOwnersOn() bool {
	if m.tmux == nil {
		return false
	}
	m.tmuxGate.Do(func() {
		out, err := m.tmux("-V")
		if err != nil || !tmuxModern(out) {
			m.tmuxLegacy.Store(true)
		}
	})
	return !m.tmuxLegacy.Load()
}

type tmuxSize struct{ cols, rows int }

type tmuxViewer struct {
	size    tmuxSize
	passive bool
	// ready is set once the pane's ready frame went out; size frames follow it.
	ready bool
}

// tmuxSession is one tmux session's pdmux viewers and its size owner, keyed by
// the session's `$id`, so a rename never splits it. Guarded by Manager.windowMu.
type tmuxSession struct {
	id      string
	viewers map[string]*tmuxViewer
	// owner is the termId of the owner; "" while nobody owns the session.
	owner       string
	ownedEver   bool
	vacantSince time.Time
	holdUntil   time.Time
	settle      *time.Timer
	settleRound uint64
	// restore is the pending return of the windows' own policy after the last
	// viewer left.
	restore *time.Timer
	// status is how many lines the status bar takes from each client.
	status int
	// size is the session's size as a client sees it (status lines included):
	// what the windows were last sized to.
	size     tmuxSize
	applying bool
	// told is the size frame each pane was sent last.
	told map[string]protocol.TerminalSize
}

// tmuxJoin adds a viewer to a tmux session: it pins the session's windows
// first, so a client attaching afterwards resizes nothing. created is set for
// the viewer whose attach created the session, which owns it (R4). Then R5.
func (m *Manager) tmuxJoin(id, termID string, size tmuxSize, passive, created bool) error {
	m.windowMu.Lock()
	defer m.windowMu.Unlock()
	pin, err := pinSession(m.tmux, id)
	if err != nil {
		return err
	}
	st := m.tmuxOwners[id]
	if st == nil {
		st = &tmuxSession{id: id, viewers: map[string]*tmuxViewer{}, told: map[string]protocol.TerminalSize{}, size: tmuxSize{pin.cols, pin.rows}}
		// A marker on a session this agent does not know: pdmux was viewing it
		// when an agent stopped. Whoever owned it is gone as of now.
		if pin.marked && !created {
			st.ownedEver, st.vacantSince = true, time.Now()
		}
		m.tmuxOwners[id] = st
	}
	if st.restore != nil {
		st.restore.Stop()
		st.restore = nil
	}
	st.status = pin.status
	st.viewers[termID] = &tmuxViewer{size: size, passive: passive}
	if hold := m.reconnectHold(); hold > 0 {
		if until := time.Now().Add(time.Duration(hold) * time.Millisecond); until.After(st.holdUntil) {
			st.holdUntil = until
		}
	}
	if created && !passive {
		m.tmuxOwn(st, termID)
		return nil
	}
	m.tmuxSettle(st)
	return nil
}

// tmuxReady marks a pane's ready frame as sent and tells it the session's size.
func (m *Manager) tmuxReady(id, termID string) {
	m.windowMu.Lock()
	st := m.tmuxOwners[id]
	var frames []protocol.TerminalSize
	if st != nil && st.viewers[termID] != nil {
		st.viewers[termID].ready = true
		frames = st.frames()
	}
	m.windowMu.Unlock()
	m.tellSizes(frames)
}

// tmuxLeave removes a viewer. An owner leaving leaves the size (R6). The last
// viewer leaving starts the grace after which the windows get their own
// policy back, unless a viewer comes back first.
func (m *Manager) tmuxLeave(id, termID string) {
	m.windowMu.Lock()
	defer m.windowMu.Unlock()
	st := m.tmuxOwners[id]
	if st == nil {
		return
	}
	delete(st.viewers, termID)
	delete(st.told, termID)
	if st.owner == termID {
		st.owner, st.vacantSince = "", time.Now()
	}
	if len(st.viewers) > 0 {
		m.tmuxSettle(st)
		return
	}
	m.stopTmuxSettle(st)
	st.restore = time.AfterFunc(m.ownerGrace, func() {
		m.windowMu.Lock()
		defer m.windowMu.Unlock()
		if m.tmuxOwners[id] != st || len(st.viewers) > 0 {
			return
		}
		delete(m.tmuxOwners, id)
		restoreWindowSize(m.tmux, id)
	})
}

// tmuxTyped makes a pane that typed into its session the owner (R1).
func (m *Manager) tmuxTyped(t *terminal, termID string) {
	if t.tmuxID == "" {
		return
	}
	m.windowMu.Lock()
	defer m.windowMu.Unlock()
	if st := m.tmuxOwners[t.tmuxID]; st != nil {
		m.tmuxOwn(st, termID)
	}
}

// tmuxResized records a pane's new size. It sizes the session only with take
// (R2) or from the owner (R3); anyone else's client shows the windows as they are.
func (m *Manager) tmuxResized(t *terminal, termID string, size tmuxSize, take bool) {
	if t.tmuxID == "" {
		return
	}
	m.windowMu.Lock()
	defer m.windowMu.Unlock()
	st := m.tmuxOwners[t.tmuxID]
	if st == nil || st.viewers[termID] == nil {
		return
	}
	st.viewers[termID].size = size
	if take {
		m.tmuxOwn(st, termID)
	}
	if st.owner == termID {
		m.tmuxApply(st)
	}
}

// tmuxOwn makes termID the owner and sizes the windows to it. Callers hold windowMu.
func (m *Manager) tmuxOwn(st *tmuxSession, termID string) {
	v := st.viewers[termID]
	if v == nil || v.passive || st.owner == termID {
		return
	}
	m.stopTmuxSettle(st)
	st.owner, st.ownedEver, st.vacantSince = termID, true, time.Time{}
	m.tmuxApply(st)
}

// tmuxSettle gives a session without an owner to the viewer left alone in it,
// now or when the grace runs out (R5). Callers hold windowMu.
func (m *Manager) tmuxSettle(st *tmuxSession) {
	m.stopTmuxSettle(st)
	if st.owner != "" {
		return
	}
	sole := ""
	for termID, v := range st.viewers {
		if v.passive {
			continue
		}
		if sole != "" {
			return
		}
		sole = termID
	}
	if sole == "" {
		return
	}
	now := time.Now()
	at := now
	if st.ownedEver {
		at = st.vacantSince.Add(m.ownerGrace)
	}
	if st.holdUntil.After(at) {
		at = st.holdUntil
	}
	if !at.After(now) {
		m.tmuxOwn(st, sole)
		return
	}
	round := st.settleRound
	st.settle = time.AfterFunc(at.Sub(now), func() {
		m.windowMu.Lock()
		defer m.windowMu.Unlock()
		if st.settleRound != round || m.tmuxOwners[st.id] != st {
			return
		}
		st.settle = nil
		m.tmuxSettle(st)
	})
}

func (m *Manager) stopTmuxSettle(st *tmuxSession) {
	st.settleRound++
	if st.settle != nil {
		st.settle.Stop()
		st.settle = nil
	}
}

// tmuxApply sizes the session's windows to its owner off the caller's
// goroutine; only the newest size is applied. When it is done every pane whose
// size or ownership changed is told. Callers hold windowMu.
func (m *Manager) tmuxApply(st *tmuxSession) {
	if st.applying {
		return
	}
	st.applying = true
	go func() {
		for {
			m.windowMu.Lock()
			want := st.size
			if owner := st.viewers[st.owner]; owner != nil {
				want = owner.size
			}
			if want == st.size {
				st.applying = false
				frames := st.frames()
				m.windowMu.Unlock()
				m.tellSizes(frames)
				return
			}
			rows := max(1, want.rows-st.status)
			m.windowMu.Unlock()
			err := resizeWindows(m.tmux, st.id, want.cols, rows)
			m.windowMu.Lock()
			if err != nil {
				st.applying = false
				frames := st.frames()
				m.windowMu.Unlock()
				m.logger.Warn("Could not size a tmux session to its owner", log.F("session", st.id), log.F("error", err.Error()))
				m.tellSizes(frames)
				return
			}
			st.size = want
			m.windowMu.Unlock()
		}
	}()
}

// frames are the size frames the session's ready panes have not been sent yet.
// Callers hold windowMu.
func (st *tmuxSession) frames() []protocol.TerminalSize {
	if st.size.cols <= 0 || st.size.rows <= 0 {
		return nil
	}
	var frames []protocol.TerminalSize
	for termID, v := range st.viewers {
		if !v.ready {
			continue
		}
		frame := protocol.TerminalSize{Type: protocol.TermSize, TermID: termID, Cols: min(st.size.cols, 1000), Rows: min(st.size.rows, 500), Owner: st.owner == termID}
		if st.told[termID] != frame {
			st.told[termID] = frame
			frames = append(frames, frame)
		}
	}
	return frames
}

func (m *Manager) tellSizes(frames []protocol.TerminalSize) {
	for i := range frames {
		m.emit(&frames[i])
	}
}

// createdTmuxID finds the `$id` of a session an attach has just created. The
// client creates it moments after it starts, so this asks a few times.
func (m *Manager) createdTmuxID(name string) string {
	for range 40 {
		if value, err := m.tmux("display-message", "-p", "-t", "="+name+":", "#{session_id}"); err == nil {
			if id := strings.TrimSpace(value); tmuxSessionIDPattern.MatchString(id) {
				return id
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	return ""
}
