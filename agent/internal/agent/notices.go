package agent

// Program notifications on their way to the server.
//
// Native sessions: the helper captures OSC 9, OSC 777, OSC 99 and the bell and
// keeps them in a ring; this agent reads what is new every second with its own
// cursor (session.NoticeReader) and asks for an early heartbeat.
//
// tmux sessions: tmux consumes OSC notifications itself, so only its bell flag
// can be seen, and only through the session list the heartbeat already reads.
//
// A notice stays queued until a heartbeat carrying it was written to the socket,
// and is dropped unsent after noticeMaxAge: a notification that arrives minutes
// late is worse than none. The server dedupes, so a notice sent twice is fine.
//
// ⚠ NOTICE TEXT IS NEVER LOGGED. It is whatever a program printed.

import (
	"context"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

const (
	// noticePollInterval is how often the helpers are asked for new notices: one
	// local request per running helper.
	noticePollInterval = time.Second
	// noticeMaxAge is how long an unsent notice waits for a connection.
	noticeMaxAge = 2 * time.Minute
	// noticeQueueMax bounds what waits; the oldest goes first.
	noticeQueueMax = 64
)

type queuedNotice struct {
	notice protocol.SessionNotice
	queued time.Time
	// id tells a notice taken for a heartbeat from one queued after it.
	id uint64
}

// noticeQueue holds notices until a heartbeat carrying them is written.
type noticeQueue struct {
	mu      sync.Mutex
	items   []queuedNotice
	next    uint64
	dropped uint64
}

// push queues a notice and reports how many were dropped to make room.
func (q *noticeQueue) push(notice protocol.SessionNotice, now time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.items) >= noticeQueueMax {
		q.items = q.items[1:]
		q.dropped++
	}
	q.next++
	q.items = append(q.items, queuedNotice{notice: notice, queued: now, id: q.next})
}

// take returns up to one heartbeat's worth of notices, oldest first, after
// dropping the ones that waited too long.
func (q *noticeQueue) take(now time.Time) ([]protocol.SessionNotice, []uint64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	kept := q.items[:0]
	for _, item := range q.items {
		if now.Sub(item.queued) < noticeMaxAge {
			kept = append(kept, item)
		} else {
			q.dropped++
		}
	}
	q.items = kept
	count := min(len(kept), protocol.SessionNoticeCapsMaxPerHeartbeat)
	notices := make([]protocol.SessionNotice, 0, count)
	ids := make([]uint64, 0, count)
	for _, item := range kept[:count] {
		notices = append(notices, item.notice)
		ids = append(ids, item.id)
	}
	return notices, ids
}

// sent forgets the notices a written heartbeat carried, and reports whether
// more are waiting.
func (q *noticeQueue) sent(ids []uint64) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	done := make(map[uint64]bool, len(ids))
	for _, id := range ids {
		done[id] = true
	}
	kept := q.items[:0]
	for _, item := range q.items {
		if !done[item.id] {
			kept = append(kept, item)
		}
	}
	q.items = kept
	return len(kept) > 0
}

// takeDropped returns and resets the count of notices dropped unsent.
func (q *noticeQueue) takeDropped() uint64 {
	q.mu.Lock()
	defer q.mu.Unlock()
	dropped := q.dropped
	q.dropped = 0
	return dropped
}

// wireNotice is a helper's notice as the contract carries it. The helper may be
// of another version, so its text is cleaned again to the contract's caps: one
// notice over a cap would fail the whole heartbeat.
func wireNotice(notice nativeSession.Notice) (protocol.SessionNotice, bool) {
	source := nativeSession.CleanNoticeText(notice.Source, 16)
	if notice.Session == "" || len(notice.Session) > 128 || source == "" || notice.At < 0 {
		return protocol.SessionNotice{}, false
	}
	wire := protocol.SessionNotice{Session: notice.Session, At: notice.At, Source: source}
	if title := nativeSession.CleanNoticeText(notice.Title, protocol.SessionNoticeCapsTitleMaxChars); title != "" {
		wire.Title = &title
	}
	if body := nativeSession.CleanNoticeText(notice.Body, protocol.SessionNoticeCapsBodyMaxChars); body != "" {
		wire.Body = &body
	}
	return wire, true
}

// watchNotices reads the helpers' new notices every second and asks for an
// early heartbeat when there are any.
func (a *Agent) watchNotices(ctx context.Context) {
	if a.nativeClient == nil || a.noticeReader == nil {
		return
	}
	ticker := time.NewTicker(noticePollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		notices, dropped := a.noticeReader.Read(ctx, a.nativeClient)
		if dropped > 0 {
			a.logger.Debug("Program notices over the rate were dropped", log.F("count", dropped))
		}
		now := time.Now()
		queued := 0
		for _, notice := range notices {
			if wire, ok := wireNotice(notice); ok {
				a.notices.push(wire, now)
				queued++
			}
		}
		if queued > 0 {
			a.requestHeartbeat()
		}
	}
}

// tmuxBells turns tmux's bell flags into notices. A flag stays set until an
// attached client looks at the window, so only a window that starts ringing is
// a notice; flags already set when the agent starts are not news.
type tmuxBells struct {
	mu     sync.Mutex
	primed bool
	seen   map[string]map[string]bool
}

// observe compares a reading's bells with the last ones. A reading that could
// not ask tmux (Bells nil) changes nothing.
func (b *tmuxBells) observe(bells map[string][]string, now time.Time) []protocol.SessionNotice {
	if bells == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	var notices []protocol.SessionNotice
	current := make(map[string]map[string]bool, len(bells))
	for id, windows := range bells {
		ringing := make(map[string]bool, len(windows))
		rang := false
		for _, window := range windows {
			ringing[window] = true
			rang = rang || !b.seen[id][window]
		}
		current[id] = ringing
		if b.primed && rang {
			notices = append(notices, protocol.SessionNotice{Session: id, At: now.UnixMilli(), Source: nativeSession.NoticeBell})
		}
	}
	b.seen, b.primed = current, true
	return notices
}

// noticeSessions wraps a session reader so the tmux bells it saw are queued and
// leave with the heartbeat that read them.
func (a *Agent) noticeSessions(inner func(context.Context) collect.SessionReading) func(context.Context) collect.SessionReading {
	return func(ctx context.Context) collect.SessionReading {
		reading := inner(ctx)
		for _, notice := range a.tmuxBells.observe(reading.Bells, time.Now()) {
			a.notices.push(notice, time.Now())
		}
		return reading
	}
}
