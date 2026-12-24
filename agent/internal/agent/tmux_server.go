package agent

// A replaced tmux server, made visible as the end of its sessions.
//
// ⚠ tmux NUMBERS SESSIONS FROM `$0` ON EVERY SERVER. The server keys what a
// person allowed for a tmux session (automated input, a lease) by host and
// session id, and it learns that a session ended only from a heartbeat without
// it. When a tmux server ends and another starts between two heartbeats (the
// last shell exits and a terminal opens a new session; the agent restarts and
// takes the server with it), the next heartbeat shows a `$0` where the last one
// showed a `$0`, and an unrelated session inherits the old one's permission.
// Measured on 2026-12-14: automation allowed on `$0`, the server ended, a new
// session `$0` read `automation.enabled: true` with the old lease on it, and a
// dispatch into it passed the server's gate.
//
// So a heartbeat that would carry the sessions of another server than the last
// heartbeat sent carries no tmux sessions, and the next one, asked for at once,
// carries the new server's. The server reads the beat between as the old
// sessions ending. A server is its pid and start time (collect.SessionFormat).
//
// ⚠ AND A LIST THAT FAILED IS NOT AN EMPTY ONE, for the same reason. While tmux
// does not answer (collect.SessionReading.TmuxUnknown), heartbeats carry the
// last tmux list that was read, as the same server. Measured on 2026-12-14: a
// tmux server stopped for 12 s made one heartbeat carry no sessions, which ends
// every tmux permission and lease on the host. The list that was sent last is
// kept in the state directory too, so a restart on a stalled host reports it.

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// tmuxServerFile keeps, in the state directory, the server whose sessions the
// last heartbeat carried and those sessions, so a restart compares against it
// and has a list to report while tmux does not answer.
const tmuxServerFile = "tmux-server"

// tmuxServerRecord is tmuxServerFile's content.
type tmuxServerRecord struct {
	Server   string                `json:"server"`
	Sessions []protocol.MuxSession `json:"sessions"`
}

var tmuxServerValue = regexp.MustCompile(`^[0-9]{1,10}:[0-9]{1,20}$`)

type tmuxServerWatch struct {
	mu sync.Mutex
	// sent is the server whose sessions the last sent heartbeat carried; empty
	// when it carried none.
	sent string
	// known is whether sent is known: false until this process sent a
	// heartbeat or read sent from path.
	known bool
	// started is when this process started, Unix seconds.
	started int64
	// path keeps sent across restarts; empty keeps it in memory only.
	path string
	// pending is what the heartbeat being built carries, until it is sent.
	pending     string
	pendingList []protocol.MuxSession
	pendingHeld bool
	pendingSet  bool
	// last is the last tmux list read, and lastServer its server: what a
	// heartbeat carries while tmux does not answer. lastAnswered is how many
	// dispatch results had been sent when that reading began. saved is the list
	// in path.
	last         []protocol.MuxSession
	lastServer   string
	lastAnswered uint64
	saved        []byte
	// failing is whether the last reading failed, so the log says it once.
	failing bool
}

func newTmuxServerWatch(path string, started time.Time) *tmuxServerWatch {
	w := &tmuxServerWatch{path: path, started: started.Unix()}
	if path == "" {
		return w
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return w
	}
	var record tmuxServerRecord
	if json.Unmarshal(data, &record) == nil && tmuxServerValue.MatchString(record.Server) && len(record.Sessions) <= 256 {
		w.sent, w.known = record.Server, true
		w.last, w.lastServer, w.saved = record.Sessions, record.Server, data
	}
	return w
}

// read records a tmux list that was read, or, when tmux did not answer, gives
// the last one in its place. It reports a change between failing and answering.
// before is how many dispatch results had been sent when this reading began,
// and now how many have been sent as it ends.
//
// ⚠ A LIST GIVEN IN PLACE OF ONE IS AS OLD AS WHEN IT WAS READ. When a dispatch
// result went out since, its sessions go without their activity: an activity
// read before a result is never sent after it (sendHeartbeat), and a session
// without one ends no wait, where an idle from before the prompt would.
func (w *tmuxServerWatch) read(reading *collect.SessionReading, tmux []protocol.MuxSession, before, now uint64) (_ []protocol.MuxSession, changed bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	changed = w.failing != reading.TmuxUnknown
	w.failing = reading.TmuxUnknown
	if !reading.TmuxUnknown {
		w.last, w.lastServer, w.lastAnswered = append([]protocol.MuxSession(nil), tmux...), reading.TmuxServer, before
		return tmux, changed
	}
	reading.TmuxServer = w.lastServer
	replay := append([]protocol.MuxSession(nil), w.last...)
	for i := range replay {
		replay[i].Shell, replay[i].ForegroundProgram = nil, nil
		if now != w.lastAnswered {
			replay[i].Activity = nil
		}
	}
	return replay, changed
}

// carry decides what the heartbeat being built carries: the tmux sessions of
// server, or (held) none of them.
//
// Before this process knows what was sent last, a server that started after
// this process did cannot be the one an earlier process reported, and is held
// back once. A server that does not name itself is never held: there is
// nothing to compare.
func (w *tmuxServerWatch) carry(server string, tmux []protocol.MuxSession) (held bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	carried := ""
	if len(tmux) > 0 {
		carried = server
	}
	switch {
	case carried == "":
	case !w.known:
		held = serverStart(carried) >= w.started
	case w.sent != "" && w.sent != carried:
		held = true
	}
	if held {
		carried, tmux = "", nil
	}
	w.pending, w.pendingList, w.pendingHeld, w.pendingSet = carried, tmux, held, true
	return held
}

// sentBeat records that the heartbeat carry decided on reached the socket, and
// reports whether it held a server's sessions back: the next heartbeat, which
// carries them, is owed at once.
func (w *tmuxServerWatch) sentBeat() (held bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.pendingSet {
		return false
	}
	w.pendingSet = false
	w.sent, w.known = w.pending, true
	w.save(w.pendingList)
	return w.pendingHeld
}

// save writes the server and sessions a sent heartbeat carried, when they
// differ from what the file holds. Best effort: a failed write costs a restart
// the comparison, and the start-time rule in carry still holds a new server
// back. The activity is left out: it is stale by the time anyone reads it.
func (w *tmuxServerWatch) save(sessions []protocol.MuxSession) {
	if w.path == "" {
		return
	}
	if w.sent == "" {
		// Nothing to compare against: the server already saw the sessions end.
		w.saved = nil
		if err := os.Remove(w.path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			_ = os.WriteFile(w.path, nil, 0o600)
		}
		return
	}
	plain := make([]protocol.MuxSession, len(sessions))
	for i, session := range sessions {
		session.Activity = nil
		session.Shell, session.ForegroundProgram = nil, nil
		plain[i] = session
	}
	data, err := json.Marshal(tmuxServerRecord{Server: w.sent, Sessions: plain})
	if err != nil || string(data) == string(w.saved) {
		return
	}
	if err := os.MkdirAll(filepath.Dir(w.path), 0o700); err != nil {
		return
	}
	temp := w.path + ".tmp"
	if err := os.WriteFile(temp, data, 0o600); err != nil {
		return
	}
	if os.Rename(temp, w.path) == nil {
		w.saved = data
	}
}

func serverStart(server string) int64 {
	_, start, _ := strings.Cut(server, ":")
	value, err := strconv.ParseInt(start, 10, 64)
	if err != nil {
		return 0
	}
	return value
}

// tmuxServerSessions puts the last tmux list in place of one tmux did not
// give, and leaves a held-back server's sessions out (tmuxServerWatch). Native
// sessions are kept: their ids are never reused.
func (a *Agent) tmuxServerSessions(inner func(context.Context) collect.SessionReading) func(context.Context) collect.SessionReading {
	return func(ctx context.Context) collect.SessionReading {
		before := a.answered.Load()
		reading := inner(ctx)
		var tmux, others []protocol.MuxSession
		for _, session := range reading.Sessions {
			if isTmuxSession(session) {
				tmux = append(tmux, session)
			} else {
				others = append(others, session)
			}
		}
		tmux, changed := a.tmuxServers.read(&reading, tmux, before, a.answered.Load())
		switch {
		case changed && reading.TmuxUnknown:
			a.logger.Warn("tmux did not answer; heartbeats carry the last tmux sessions until it does",
				log.F("error", reading.TmuxError), log.F("sessions", len(tmux)))
		case changed:
			a.logger.Info("tmux answers again")
		}
		if a.tmuxServers.carry(reading.TmuxServer, tmux) {
			a.logger.Info("A new tmux server's sessions wait one heartbeat, so the server sees the old ones end",
				log.F("tmuxServer", reading.TmuxServer))
			tmux = nil
		}
		reading.Sessions = append(append(make([]protocol.MuxSession, 0, len(tmux)+len(others)), tmux...), others...)
		return reading
	}
}

func isTmuxSession(session protocol.MuxSession) bool {
	return session.Backend == nil || *session.Backend == "tmux"
}
