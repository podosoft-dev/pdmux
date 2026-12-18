package activity

import (
	"slices"
	"time"
)

// unheardTurns is how many turns a CLI ends on screen in one terminal, with no
// hook of that terminal arriving during any of them, before the observer says
// the CLI's hooks reach no session. One is not enough: a hook process can be
// slow to start once, and a turn can be too short for a pass to see it begin.
const unheardTurns = 2

// detachedWindow is how long ago a hook of the CLI may have run from a process in
// no terminal (HookStore.MarkDetached) for unheard turns to count. Prune removes
// the mark after the same day.
//
// ⚠ UNHEARD TURNS IN A TERMINAL ARE NOT ENOUGH ON THEIR OWN. A Claude Code session
// opened before the hooks were installed never runs them, and one such terminal
// said the hooks of every Claude session reach nothing. What is known to swallow
// hooks is a shared runner in no terminal (Codex 0.178.0's app-server), and the
// hook command marks when it runs from one.
const detachedWindow = 24 * time.Hour

// unheardQuiet is how long no hook of the CLI must have reached any terminal before
// it is called unheard again. A hook that reaches a terminal takes the name off at
// once (TC-PDAGENT-500); this keeps one heard terminal and one unheard terminal
// from turning the state, and with it the hook state's stamp, over every two turns.
const unheardQuiet = 10 * time.Minute

// turnWatch follows the turns the screen shows in one terminal, and whether a
// hook of the terminal arrived during each (Observer.watchTurn).
type turnWatch struct {
	adapter string
	pid     int
	// hookAt is the newest accepted hook record's At seen in this terminal, and
	// turnHookAt what it was when the screen showed the current turn begin.
	hookAt, turnHookAt int64
	inTurn             bool
	// missed counts the turns ended since missedFrom with no hook of the terminal.
	missed     int
	missedFrom time.Time
}

// watchTurn counts a turn the screen saw end (busy or asking, then idle) in a
// terminal, and whether its hooks were heard. o.mu is held.
//
// ⚠ A HOOK THAT IS INSTALLED AND RUNS CAN STILL REACH NO SESSION. Codex 0.178.0
// runs the hooks of every session from one shared daemon (Detached), so none of
// them is any terminal's, and its sessions are read from the screen only while
// the host says the hooks are installed. The host says so instead (Unheard).
func (o *Observer) watchTurn(watch *turnWatch, adapter string, pid int, screen string, hook *HookRecord, at time.Time) {
	switch {
	case watch.adapter != adapter:
		*watch = turnWatch{adapter: adapter, pid: pid}
	case watch.pid != pid:
		// Another run of the CLI: a turn the last one began is not this one's.
		watch.pid, watch.inTurn = pid, false
	}
	var hookAt int64
	if hook != nil {
		hookAt = hook.At
	}
	if hookAt > watch.hookAt {
		// A hook of this terminal arrived: the CLI's hooks reach its sessions.
		watch.hookAt = hookAt
		o.heard[adapter] = at
		delete(o.unheard, adapter)
	}
	switch screen {
	case StateBusy, StateWaiting:
		if !watch.inTurn {
			watch.inTurn, watch.turnHookAt = true, hookAt
		}
	case StateIdle:
		if !watch.inTurn {
			return
		}
		watch.inTurn = false
		if hookAt > watch.turnHookAt {
			watch.missed = 0
			return
		}
		// A streak that began before a hook of this CLI reached any terminal
		// says nothing about the hooks now.
		if watch.missed == 0 || watch.missedFrom.Before(o.heard[adapter]) {
			watch.missed, watch.missedFrom = 0, at
		}
		watch.missed++
		if watch.missed >= unheardTurns && o.unheardMayStart(adapter, at) {
			if _, ok := o.unheard[adapter]; !ok {
				o.unheard[adapter] = at
			}
		}
	}
}

// unheardMayStart is whether a streak of unheard turns may make adapter unheard at
// at: a hook of it ran from a process in no terminal within detachedWindow, and none
// reached a terminal within unheardQuiet. o.mu is held.
func (o *Observer) unheardMayStart(adapter string, at time.Time) bool {
	if o.hooks == nil {
		return false
	}
	detached := o.hooks.DetachedAt(adapter)
	if detached == 0 || at.Sub(time.Unix(detached, 0)) > detachedWindow {
		return false
	}
	heard := o.heard[adapter]
	return heard.IsZero() || at.Sub(heard) >= unheardQuiet
}

// Unheard names the CLIs whose hooks reached no terminal while the screen saw
// one of their sessions end unheardTurns turns, after a hook of the CLI ran from a
// process in no terminal (unheardMayStart), sorted. A hook of the CLI that
// reaches any terminal takes its name off again. The agent reports it as the
// reason `no-signal` of a CLI whose hooks are installed (docs/AUTOMATION.md).
func (o *Observer) Unheard() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	names := make([]string, 0, len(o.unheard))
	for name := range o.unheard {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}
