package agent

import (
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// heldResultsMax is how many command results the agent keeps while it has no
// connection. Eight times execSlots: a command ends while the server restarts,
// and a vote sends several at once. A result holds two streams of at most
// protocol.ExecOutputMax bytes each, so the list stays near 4 MB at most.
const heldResultsMax = 32

// heldResultAge is how long a held result is worth sending. Six times the longest
// command the contract allows (600 s) and longer than a server restart or a
// deploy. The step it answers has waited that long and is for a person to look at
// by then, and the output (which can hold anything the command printed) does not
// stay in memory for good.
const heldResultAge = time.Hour

// heldResult is one command result that found no connection, and when it was held.
type heldResult struct {
	result protocol.ExecResult
	at     time.Time
}

// execHeld keeps command results the server has not had, oldest first.
//
// ⚠ A RESULT IS IN THE LIST OR IN ONE SENDER'S HANDS, NEVER BOTH. take empties the
// list, and only what was not sent goes back, so a result that reached the socket
// is not sent again.
type execHeld struct {
	mu    sync.Mutex
	items []heldResult
}

// hold adds a result and returns the oldest ones it pushed out of the list.
func (h *execHeld) hold(result protocol.ExecResult, at time.Time) []heldResult {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.items = append(h.items, heldResult{result: result, at: at})
	return h.trim()
}

// take empties the list and returns what it held, oldest first.
func (h *execHeld) take() []heldResult {
	h.mu.Lock()
	defer h.mu.Unlock()
	items := h.items
	h.items = nil
	return items
}

// putBack returns results that were not sent ahead of any held since, and returns
// the oldest ones that no longer fit.
func (h *execHeld) putBack(items []heldResult) []heldResult {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.items = append(append([]heldResult(nil), items...), h.items...)
	return h.trim()
}

func (h *execHeld) count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.items)
}

// trim drops the oldest results over heldResultsMax. h.mu is held.
func (h *execHeld) trim() []heldResult {
	over := len(h.items) - heldResultsMax
	if over <= 0 {
		return nil
	}
	dropped := append([]heldResult(nil), h.items[:over]...)
	h.items = append([]heldResult(nil), h.items[over:]...)
	return dropped
}

// sendExecResult sends a command's result, or keeps it for the next connection.
//
// ⚠ A COMMAND CAN END WHILE THE SERVER RESTARTS. Its result was sent once and lost
// with the socket, and the step that ran it waited for an answer that never came.
// The server takes a result that comes in after a restart (AgentExecService.settle).
func (a *Agent) sendExecResult(result protocol.ExecResult) {
	frame := &protocol.ExecResultFrame{Result: result}
	if a.client.Send(frame) {
		return
	}
	if _, err := protocol.EncodeUpstream(frame); err != nil {
		// Not the connection: a frame the contract refuses (Send said so) would only
		// stand in front of the others until it is too old.
		return
	}
	a.logger.Warn("Holding a command result until the server is back", log.F("commandId", result.CommandID))
	a.logHeldDrops(a.execHeld.hold(result, a.heldNow()), "full")
	// The server may have welcomed this agent between the send and the hold, and
	// that welcome found nothing to send.
	if a.accepted.Load() {
		a.sendHeldResults()
	}
}

// sendHeldResults sends the held results in order, after a welcome. What cannot be
// sent stays for the next one; what is older than heldResultAge is dropped.
func (a *Agent) sendHeldResults() {
	a.heldSending.Lock()
	defer a.heldSending.Unlock()
	items := a.execHeld.take()
	now := a.heldNow()
	sent := 0
	for index, item := range items {
		if now.Sub(item.at) > heldResultAge {
			a.logHeldDrops([]heldResult{item}, "too old")
			continue
		}
		if !a.client.Send(&protocol.ExecResultFrame{Result: item.result}) {
			a.logHeldDrops(a.execHeld.putBack(items[index:]), "full")
			break
		}
		sent++
	}
	if sent > 0 {
		a.logger.Info("Sent held command results", log.F("count", sent))
	}
}

func (a *Agent) logHeldDrops(dropped []heldResult, why string) {
	for _, item := range dropped {
		a.logger.Warn("Dropped a held command result",
			log.F("commandId", item.result.CommandID),
			log.F("reason", why),
			log.F("ageMs", a.heldNow().Sub(item.at).Milliseconds()))
	}
}

func (a *Agent) heldNow() time.Time {
	if a.heldClock != nil {
		return a.heldClock()
	}
	return time.Now()
}
