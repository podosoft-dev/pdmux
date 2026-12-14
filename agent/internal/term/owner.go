package term

import (
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// ServerConnected records that the agent has just connected to its server. The
// server then reopens every pane it held for this host at once, so for the
// next grace (session.OwnerGrace) a viewer that finds itself alone in a session does
// not take its size: the session's other viewers are on their way back.
func (m *Manager) ServerConnected() { m.connectedAt.Store(time.Now().UnixNano()) }

// reconnectHold is how many milliseconds of that grace are left; 0 when none.
func (m *Manager) reconnectHold() int {
	at := m.connectedAt.Load()
	if at == 0 {
		return 0
	}
	left := m.ownerGrace - time.Since(time.Unix(0, at))
	if left <= 0 {
		return 0
	}
	return int(left.Milliseconds())
}

// passiveTarget is whether a pane is opened by a tool rather than a person. A
// passive viewer never owns a session's size and never changes it.
func passiveTarget(target protocol.TerminalTarget) bool {
	return target.Passive != nil && *target.Passive
}
