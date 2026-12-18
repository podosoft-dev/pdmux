package agent

import (
	"context"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const (
	// DefaultHooksPoll is how often the settings files are stat'ed for a change.
	// A stat is cheap; a look runs each CLI's `--version`.
	DefaultHooksPoll = 30 * time.Second
	// DefaultHooksInterval is how often the hook state is read again with no
	// file having changed: a CLI updated in place changes which events it knows,
	// and that moves no settings file.
	DefaultHooksInterval = 15 * time.Minute
)

// What the server's config said about hooks the agent installs by itself.
const (
	hooksUnsaid int32 = iota // no config yet
	hooksAllowed
	hooksRefused
)

// hookReport holds the last reading of the hook state and what this connection
// has been told of it.
//
// ⚠ A HEARTBEAT CARRIES IT ONLY WHEN IT IS NEWS: the first beat of a connection
// (the hello does not carry it) and each beat after a reading that differs from
// the one before. A reading that found the same thing again is kept and not
// sent, so the key is not on a frame that goes out every few seconds to repeat
// itself.
type hookReport struct {
	mu         sync.Mutex
	current    *protocol.HookState
	generation uint64
	told       uint64
	// epoch counts connections: a beat built for one connection is not
	// counted as told to the next.
	epoch uint64
}

// What the contract allows of a reading; a reading beyond it would be refused
// as a whole, and with it the heartbeat that carries it.
const (
	maxHookPrograms = 8
	maxHookID       = 32
	maxHookState    = 16
	maxHookVersion  = 64
	maxHookEvents   = 64
	maxHookBy       = 16
	maxHookReason   = 24
)

// clampHookState keeps a reading inside the contract. A state word longer than
// the contract allows is said as unknown, a program with no usable id is left
// out, a version or a count that does not fit is dropped from its program, and
// at most maxHookPrograms are kept. So a future agent state or a hostile file
// cannot make the server refuse a whole heartbeat.
func clampHookState(found protocol.HookState) protocol.HookState {
	programs := make([]protocol.HookProgram, 0, len(found.Programs))
	for _, program := range found.Programs {
		if program.ID == "" || len(program.ID) > maxHookID || len(programs) == maxHookPrograms {
			continue
		}
		if program.State == "" || len(program.State) > maxHookState {
			program.State = "unknown"
		}
		if program.Version != nil && (*program.Version == "" || len(*program.Version) > maxHookVersion) {
			program.Version = nil
		}
		for _, count := range []*int{program.Found, program.Expected} {
			if count != nil && (*count < 0 || *count > maxHookEvents) {
				program.Found, program.Expected = nil, nil
			}
		}
		for _, text := range []struct {
			value **string
			most  int
		}{{&program.By, maxHookBy}, {&program.Reason, maxHookReason}} {
			if *text.value != nil && (**text.value == "" || len(**text.value) > text.most) {
				*text.value = nil
			}
		}
		for _, at := range []**int64{&program.At, &program.SeenAt} {
			if *at != nil && **at <= 0 {
				*at = nil
			}
		}
		programs = append(programs, program)
	}
	found.Programs = programs
	if found.Bin != nil && !protocol.HookBinOK(*found.Bin) {
		found.Bin = nil
	}
	if found.User != nil && !protocol.HookUserOK(*found.User) {
		found.User = nil
	}
	return found
}

// store records a reading and reports whether it differs from the last one
// (CheckedAt aside).
func (h *hookReport) store(found protocol.HookState) bool {
	found = clampHookState(found)
	h.mu.Lock()
	defer h.mu.Unlock()
	changed := h.current == nil || !reflect.DeepEqual(h.current.Programs, found.Programs) || !reflect.DeepEqual(h.current.Bin, found.Bin) || !reflect.DeepEqual(h.current.User, found.User)
	if changed {
		h.generation++
	}
	h.current = &found
	return changed
}

// connected is a new connection: it has been told nothing yet.
func (h *hookReport) connected() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.told = 0
	h.epoch++
}

// pending is the reading the next heartbeat must carry, nil when the connection
// already has it, with the ticket to give sent once that heartbeat is written.
func (h *hookReport) pending() (*protocol.HookState, hookTicket) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.current == nil || h.told == h.generation {
		return nil, hookTicket{}
	}
	return h.current, hookTicket{generation: h.generation, epoch: h.epoch}
}

// hookTicket says which reading, on which connection, a heartbeat carried.
type hookTicket struct{ generation, epoch uint64 }

// sent marks a reading as told, because the heartbeat that carried it was
// written. A beat that was not written leaves it owed, so the next beat
// carries it again.
func (h *hookReport) sent(ticket hookTicket) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if ticket.epoch == h.epoch && ticket.generation > h.told {
		h.told = ticket.generation
	}
}

// forHeartbeat is pending, for a caller that has no way to tell whether the
// beat was written and so counts it as sent.
func (h *hookReport) forHeartbeat() *protocol.HookState {
	state, ticket := h.pending()
	if state != nil {
		h.sent(ticket)
	}
	return state
}

// lookHooks reads at once, then again when stamp changes (checked every poll)
// and every interval, until ctx ends. Before each reading the agent's own hooks are put
// in, brought up to date or taken out (Options.InstallHooks), once the server's first
// config has said whether this organization allows it.
func (a *Agent) lookHooks(ctx context.Context, look func(context.Context, *protocol.AiPrograms) protocol.HookState, stamp func() string, poll, interval time.Duration) {
	if look == nil {
		return
	}
	if poll <= 0 {
		poll = DefaultHooksPoll
	}
	if interval <= 0 {
		interval = DefaultHooksInterval
	}
	var last string
	var lastAt time.Time
	for {
		// A look of the installed CLIs that finished since the last reading is
		// a change too: the versions the events are counted for come from it.
		programs, lookedAt := a.programs.snapshot()
		allowed := hooksUnsaid
		if a.installHooks != nil {
			allowed = a.hooksAllowed.Load()
		}
		now := strconv.FormatUint(lookedAt, 10) + "|" + strconv.Itoa(int(allowed)) + "|"
		if stamp != nil {
			now += stamp()
		}
		unheard := a.unheardHooks()
		now += "|" + strings.Join(unheard, ",")
		if lastAt.IsZero() || now != last || time.Since(lastAt) >= interval {
			// The stamp is taken first: a file that changes during the look
			// changes the next stamp and is read again.
			if allowed != hooksUnsaid {
				a.installHooks(ctx, programs, allowed == hooksRefused)
			}
			found := withUnheard(look(ctx, programs), unheard)
			if ctx.Err() != nil {
				return
			}
			last, lastAt = now, time.Now()
			if a.hooks.store(found) {
				a.logger.Info("Hook state read", log.F("hooks", describeHooks(found)))
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(poll):
		}
	}
}

// describeHooks is a reading as one log value: `claude installed 2.1.346,
// codex partial 6/8`. States and versions only, never a path.
func describeHooks(found protocol.HookState) string {
	out := ""
	for i, program := range found.Programs {
		if i > 0 {
			out += ", "
		}
		out += program.ID + " " + program.State
		if program.Found != nil && program.Expected != nil {
			out += " " + strconv.Itoa(*program.Found) + "/" + strconv.Itoa(*program.Expected)
		}
		if program.Version != nil {
			out += " " + *program.Version
		}
	}
	if out == "" {
		return "none"
	}
	return out
}

// unheardHooks is Options.HooksUnheard, or what the observer found: the CLIs
// whose installed hooks reach no session.
func (a *Agent) unheardHooks() []string {
	if a.hooksUnheard != nil {
		return a.hooksUnheard()
	}
	if a.activity != nil {
		return a.activity.Unheard()
	}
	return nil
}

// reasonNoSignal is the reason of a CLI whose hooks are installed and reach no
// session: its sessions are read from the screen (docs/AUTOMATION.md §2.2).
const reasonNoSignal = "no-signal"

// withUnheard gives the reason no-signal to each unheard CLI whose hooks the
// reading found installed and gave no other reason. A reason the reading gave
// says more (for Codex, `needs-trust`: no hook has run at all).
func withUnheard(found protocol.HookState, unheard []string) protocol.HookState {
	if len(unheard) == 0 {
		return found
	}
	programs := make([]protocol.HookProgram, len(found.Programs))
	for i, program := range found.Programs {
		if program.State == "installed" && program.Reason == nil && slices.Contains(unheard, program.ID) {
			reason := reasonNoSignal
			program.Reason = &reason
		}
		programs[i] = program
	}
	found.Programs = programs
	return found
}
