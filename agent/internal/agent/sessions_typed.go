package agent

import (
	"context"
	"sync"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// sessionsTyped is what telling a CLI of its notes needs of the last look at the sessions:
// when a person last typed in each (Unix seconds), which the pace of the calls counts from
// (activity.HookStore.TellByWake), and which have a Codex that runs no turn (codex_queue.go).
type sessionsTyped struct {
	mu    sync.Mutex
	last  map[string]int64
	codex []codexIdle
}

// keep is read, remembering what it says of every session.
func (s *sessionsTyped) keep(read func(context.Context) collect.SessionReading) func(context.Context) collect.SessionReading {
	return func(ctx context.Context) collect.SessionReading {
		reading := read(ctx)
		s.note(reading.Sessions)
		return reading
	}
}

func (s *sessionsTyped) note(sessions []protocol.MuxSession) {
	last := map[string]int64{}
	var codex []codexIdle
	for _, session := range sessions {
		seen := session.Activity
		if seen == nil {
			continue
		}
		idle := codexIdle{}
		if session.SessionID != nil {
			idle.native = *session.SessionID
		} else if session.TmuxID != nil {
			idle.tmux = *session.TmuxID
		}
		if seen.HumanInputAt != nil {
			idle.humanAt = *seen.HumanInputAt
			last[idle.native+idle.tmux] = idle.humanAt
		}
		// A half-written prompt too: its queue leaves the input box alone, and nothing is typed there.
		if (seen.State == activity.StateIdle || seen.State == activity.StateDraft) && seen.Profile != nil && *seen.Profile == "codex" && seen.Conversation != nil {
			idle.conversation = seen.Conversation.ID
			// A copy: the look goes on to write in what it was read from.
			copied := *seen
			idle.seen = &copied
			codex = append(codex, idle)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.last, s.codex = last, codex
}

func (s *sessionsTyped) at(session protocol.LocalSession) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.last[local.SessionKey(session)]
}

func (s *sessionsTyped) idleCodex() []codexIdle {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.codex
}
