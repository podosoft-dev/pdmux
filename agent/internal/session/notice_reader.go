package session

import (
	"context"
	"errors"
	"os"
	"slices"
	"sync"
	"time"
)

// noticeRetry is how long a reader leaves an engine that does not know
// `notices` (one older than notifications) before asking again. Such an engine
// keeps its programs through agent updates, so it may be around for weeks;
// asking every second would only collect the same refusal. One that let the
// deadline pass is left as long: until it answers, each look would hold up the
// notices of the others by that deadline. Its own are kept for noticeKeep.
const noticeRetry = time.Minute

// NoticeReader reads every engine's notices with cursors of its own, so other
// readers of the same engines (another agent, the CLI) see the same notices.
//
// A reader that meets an engine for the first time takes only notices raised
// after the reader started: an agent that restarts does not report again what
// the previous one already did, and loses nothing raised since it started.
type NoticeReader struct {
	mu      sync.Mutex
	since   int64
	cursors map[string]*noticeCursor
	now     func() time.Time
}

type noticeCursor struct {
	epoch   string
	after   uint64
	dropped uint64
	// retry is when to ask an engine that refused `notices` again.
	retry time.Time
}

// NewNoticeReader starts a reader whose first look at each engine keeps what
// was raised from since on.
func NewNoticeReader(since time.Time) *NoticeReader {
	return &NoticeReader{since: since.UnixMilli(), cursors: map[string]*noticeCursor{}, now: time.Now}
}

// Read returns the notices every running engine raised since the last Read,
// oldest first per engine, and how many the engines' rates dropped meanwhile.
// It never starts an engine, and an engine that does not answer or does not
// know `notices` contributes nothing and no error.
func (r *NoticeReader) Read(ctx context.Context, c *Client) ([]Notice, uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var notices []Notice
	var dropped uint64
	dirs := engineDirs(c.Root)
	// A slot is used once and removed after its engine stops.
	for dir := range r.cursors {
		if !slices.Contains(dirs, dir) {
			delete(r.cursors, dir)
		}
	}
	for _, dir := range dirs {
		cursor := r.cursors[dir]
		if cursor == nil {
			cursor = &noticeCursor{}
			r.cursors[dir] = cursor
		}
		if r.now().Before(cursor.retry) {
			continue
		}
		found, gone := r.readEngine(ctx, c, dir, cursor)
		notices = append(notices, found...)
		dropped += gone
	}
	return notices, dropped
}

func (r *NoticeReader) readEngine(ctx context.Context, c *Client, dir string, cursor *noticeCursor) ([]Notice, uint64) {
	reply, err := c.requestAt(ctx, dir, Request{Action: "notices", After: cursor.after})
	if err != nil {
		if err.Error() == "INVALID_SESSION_ACTION" || errors.Is(err, os.ErrDeadlineExceeded) {
			cursor.retry = r.now().Add(noticeRetry)
		}
		return nil, 0
	}
	fresh := reply.NoticeEpoch != cursor.epoch
	if fresh && cursor.after != 0 {
		// Another engine answers in this directory now; its sequence started
		// again, so the cursor means nothing to it.
		if reply, err = c.requestAt(ctx, dir, Request{Action: "notices"}); err != nil {
			return nil, 0
		}
	}
	var dropped uint64
	if fresh {
		cursor.epoch, cursor.dropped = reply.NoticeEpoch, 0
	}
	if reply.NoticesDropped > cursor.dropped {
		dropped = reply.NoticesDropped - cursor.dropped
	}
	cursor.dropped = reply.NoticesDropped
	cursor.after = reply.NoticeSeq
	kept := make([]Notice, 0, len(reply.Notices))
	for _, notice := range reply.Notices {
		if fresh && notice.At < r.since {
			continue
		}
		kept = append(kept, notice)
	}
	return kept, dropped
}
