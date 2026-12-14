package session

import "time"

// One size owner per session.
//
// A session has one screen and any number of viewers, each with its own size.
// The screen takes the size of one of them, its owner, and every other viewer
// is shown a viewport of that screen. Which viewer owns it is decided by what
// a person does, never by a viewer arriving, reconnecting or being focused:
//
//   - R1: typing (keys or a paste, not wheel, mouse or focus reports) makes the
//     typist the owner. Input an automation sends (Engine.Send) never does.
//   - R2: a resize with Take makes its viewer the owner.
//   - R3: the owner's resizes size the screen; anyone else's resize changes only
//     what that viewer is shown.
//   - R4: attaching, reattaching and refreshing change neither owner nor size.
//     The viewer that creates a session owns it, since the screen is its size.
//   - R5: a viewer left alone in a session without an owner owns it: at once if
//     the session never had one or has had none for OwnerGrace, otherwise when
//     OwnerGrace runs out. An attach may ask to hold that (Request.Hold) when
//     its agent has just reconnected and the other viewers are on their way back.
//   - R6: when the owner leaves, the screen keeps its size and nobody owns it
//     until R1, R2 or R5 applies.
//
// A passive viewer (Request.Passive, a tool typing through a pane) never owns,
// and does not count as a viewer for R5. Every screen a viewer is sent says
// whether it owns the session (Screen.Owner).

func afterFunc(delay time.Duration, run func()) func() bool {
	return time.AfterFunc(delay, run).Stop
}

// attached applies R4 and R5 to a viewer that has just joined s. Callers hold e.mu.
func (e *Engine) attached(s *running, v *View, created bool, hold int) {
	if hold > 0 {
		if until := e.now().Add(time.Duration(hold) * time.Millisecond); until.After(s.holdUntil) {
			s.holdUntil = until
		}
	}
	if created && !v.passive {
		e.own(s, v)
		return
	}
	e.settleOwner(s)
}

// left applies R6 and then R5 to a viewer that has just left s. Callers hold e.mu.
func (e *Engine) left(s *running, v *View) {
	if s.owner == v {
		s.owner = nil
		s.vacantSince = e.now()
	}
	e.settleOwner(s)
}

// own makes v the owner of s and sizes the screen to it. Every viewer is sent a
// screen at once, so each learns whether it owns the session. Callers hold e.mu.
func (e *Engine) own(s *running, v *View) {
	if v.passive || s.owner == v {
		return
	}
	e.stopSettle(s)
	s.owner, s.ownedEver, s.vacantSince = v, true, time.Time{}
	e.resize(s)
	for view := range s.views {
		view.last = nil
		e.render(s, view, true)
	}
}

// settleOwner gives a session without an owner to the viewer left alone in it,
// now or when the grace runs out (R5). Callers hold e.mu.
func (e *Engine) settleOwner(s *running) {
	e.stopSettle(s)
	if s.closed || s.owner != nil {
		return
	}
	sole := soleViewer(s)
	if sole == nil {
		return
	}
	now := e.now()
	at := now
	if s.ownedEver {
		at = s.vacantSince.Add(OwnerGrace)
	}
	if s.holdUntil.After(at) {
		at = s.holdUntil
	}
	if !at.After(now) {
		e.own(s, sole)
		return
	}
	round := s.settleRound
	s.settle = e.after(at.Sub(now), func() {
		e.mu.Lock()
		defer e.mu.Unlock()
		if s.settleRound != round {
			return
		}
		s.settle = nil
		e.settleOwner(s)
	})
}

// stopSettle cancels a pending R5. Callers hold e.mu.
func (e *Engine) stopSettle(s *running) {
	s.settleRound++
	if s.settle != nil {
		s.settle()
		s.settle = nil
	}
}

// soleViewer is the one viewer a person may sit at, or nil when there is none
// or more than one.
func soleViewer(s *running) *View {
	var sole *View
	for v := range s.views {
		if v.passive {
			continue
		}
		if sole != nil {
			return nil
		}
		sole = v
	}
	return sole
}
