package session

// Program notifications: what a program in a session raises to get a person's
// attention, kept here so it can be reported while nobody is viewing.
//
// The helper keeps them, not the network agent, because the helper owns the PTY
// and outlives agent restarts and updates. It keeps the facts (who, when, what
// text) and a bounded ring with an increasing sequence; a reader asks for what
// came after the sequence it last saw. Readers keep their own cursor, so several
// of them (an agent, a second agent, a command-line client) never take notices
// from each other.
//
// ⚠ THE TEXT IS THE PROGRAM'S AND IS NEVER LOGGED. It may be anything a program
// in the terminal chose to print.

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// NoticeTitleMax and NoticeBodyMax are the contract's caps, in runes
	// (SESSION_NOTICE_CAPS). Code points are what zod and JSON Schema count.
	NoticeTitleMax = 120
	NoticeBodyMax  = 400

	// noticesPerSession is each session's share of the ring, and noticesTotal the
	// ring itself: every session's share, so one session cannot push another's out.
	noticesPerSession = 16
	noticesTotal      = MaxSessions * noticesPerSession
	// noticeKeep is how long the ring keeps a notice. Readers poll every second;
	// the agent drops what it could not send within two minutes anyway.
	noticeKeep = 10 * time.Minute
	// maxNoticesReply bounds one `notices` reply; a reader asks again for the rest.
	maxNoticesReply = 64

	// noticeGap and noticesPerMinute are each session's rate: a program that
	// rings on every line of output gets one notice every two seconds, at most
	// twenty a minute, and the rest are counted, not kept.
	noticeGap        = 2 * time.Second
	noticesPerMinute = 20
	// bellAfterTyping is how long after a person typed a bell is still theirs:
	// a shell rings it at a completion with no match, under their fingers.
	bellAfterTyping = 3 * time.Second

	// Kitty notifications (OSC 99) may arrive in chunks. An unfinished one holds
	// at most kittyPendingBytes of text, a session at most kittyPending of them,
	// and each is forgotten kittyExpiry after its first chunk.
	kittyPending      = 4
	kittyPendingBytes = 4 << 10
	kittyExpiry       = 30 * time.Second
)

// Notice sources. The contract keeps the source an open string; these are the
// ones this helper produces.
const (
	NoticeOSC9   = "osc9"
	NoticeOSC777 = "osc777"
	NoticeOSC99  = "osc99"
	NoticeBell   = "bell"
)

// Notice is one notification, as the `notices` operation returns it. Seq orders
// notices across the engine's sessions; Session is the session's UUID; At is
// Unix milliseconds. Title and Body are plain text, already cleaned.
type Notice struct {
	Seq     uint64 `json:"seq"`
	Session string `json:"session"`
	At      int64  `json:"at"`
	Source  string `json:"source"`
	Title   string `json:"title,omitempty"`
	Body    string `json:"body,omitempty"`
}

// CleanNoticeText makes program text safe to show as plain text: invalid UTF-8
// becomes U+FFFD, line breaks and tabs become spaces, other control characters
// (C0, DEL, C1) are removed, and the result is trimmed and cut to max runes.
// A cut never splits a character, and does not leave a joiner dangling at the
// end of a cut emoji sequence.
func CleanNoticeText(text string, max int) string {
	text = strings.ToValidUTF8(text, "�")
	var out strings.Builder
	out.Grow(min(len(text), max*4))
	for _, r := range text {
		switch {
		case r == '\t' || r == '\n' || r == '\r':
			out.WriteByte(' ')
		case r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0):
		default:
			out.WriteRune(r)
		}
	}
	cleaned := strings.TrimSpace(out.String())
	if utf8.RuneCountInString(cleaned) <= max {
		return cleaned
	}
	cut, count := 0, 0
	for index := range cleaned {
		if count == max {
			cut = index
			break
		}
		count++
	}
	return strings.TrimRight(cleaned[:cut], " ‍")
}

// noticeLimiter is one session's rate.
type noticeLimiter struct {
	// accepted holds the times of notices let through in the last minute.
	accepted []time.Time
}

func (l *noticeLimiter) allow(now time.Time) bool {
	kept := l.accepted[:0]
	for _, at := range l.accepted {
		if now.Sub(at) < time.Minute {
			kept = append(kept, at)
		}
	}
	l.accepted = kept
	if len(kept) > 0 && now.Sub(kept[len(kept)-1]) < noticeGap {
		return false
	}
	if len(kept) >= noticesPerMinute {
		return false
	}
	l.accepted = append(l.accepted, now)
	return true
}

// kittyNotice is an OSC 99 notification still arriving in chunks.
type kittyNotice struct {
	started     time.Time
	title, body []byte
	over        bool
}

// kittyAssembler joins OSC 99 chunks by their `i` key.
type kittyAssembler struct {
	pending map[string]*kittyNotice
	order   []string
}

// noticeText is a notification's text before it is cleaned.
type noticeText struct {
	source, title, body string
}

// parseOSC9 reads `OSC 9 ; message`. ConEmu uses OSC 9 for numbered commands
// (`4;1;50` reports progress, many tools send it), so a message that starts with
// one or two digits and a semicolon is not a notification.
func parseOSC9(payload []byte) (noticeText, bool) {
	digits := 0
	for digits < len(payload) && digits < 3 && payload[digits] >= '0' && payload[digits] <= '9' {
		digits++
	}
	if digits >= 1 && digits <= 2 && digits < len(payload) && payload[digits] == ';' {
		return noticeText{}, false
	}
	return noticeText{source: NoticeOSC9, body: string(payload)}, true
}

// parseOSC777 reads `OSC 777 ; notify ; title ; body`; the body may contain
// semicolons. Other 777 commands are not notifications.
func parseOSC777(payload []byte) (noticeText, bool) {
	parts := bytes.SplitN(payload, []byte{';'}, 3)
	if len(parts) < 2 || string(parts[0]) != "notify" {
		return noticeText{}, false
	}
	text := noticeText{source: NoticeOSC777, title: string(parts[1])}
	if len(parts) == 3 {
		text.body = string(parts[2])
	}
	return text, true
}

// add reads one `OSC 99 ; metadata ; payload` chunk and returns a notification
// when the chunk completes one. Only titles and bodies are kept: queries, close
// and alive requests are ignored, and icon or button chunks only end the
// notification they belong to.
func (k *kittyAssembler) add(payload []byte, now time.Time) (noticeText, bool) {
	k.expire(now)
	metadata, data, found := bytes.Cut(payload, []byte{';'})
	if !found {
		return noticeText{}, false
	}
	id, kind, done, encoded := "", "title", true, false
	for _, pair := range bytes.Split(metadata, []byte{':'}) {
		key, value, _ := bytes.Cut(pair, []byte{'='})
		switch string(key) {
		case "i":
			id = string(value)
		case "p":
			kind = string(value)
		case "d":
			done = string(value) != "0"
		case "e":
			encoded = string(value) == "1"
		}
	}
	if len(id) > 64 {
		return noticeText{}, false
	}
	switch kind {
	case "title", "body", "icon", "buttons":
	default:
		// `?` asks what the terminal supports, `close` and `alive` are about a
		// notification already shown: none of them is one.
		return noticeText{}, false
	}
	notice := k.pending[id]
	if notice == nil {
		if len(k.order) >= kittyPending {
			delete(k.pending, k.order[0])
			k.order = k.order[1:]
		}
		if k.pending == nil {
			k.pending = map[string]*kittyNotice{}
		}
		notice = &kittyNotice{started: now}
		k.pending[id] = notice
		k.order = append(k.order, id)
	}
	if kind == "title" || kind == "body" {
		if encoded {
			decoded, err := base64.StdEncoding.DecodeString(string(data))
			if err != nil {
				decoded, err = base64.RawStdEncoding.DecodeString(string(data))
			}
			if err != nil {
				notice.over = true
			}
			data = decoded
		}
		target := &notice.title
		if kind == "body" {
			target = &notice.body
		}
		if len(notice.title)+len(notice.body)+len(data) > kittyPendingBytes {
			notice.over = true
		} else if !notice.over {
			*target = append(*target, data...)
		}
	}
	if !done {
		return noticeText{}, false
	}
	k.forget(id)
	if notice.over {
		return noticeText{}, false
	}
	return noticeText{source: NoticeOSC99, title: string(notice.title), body: string(notice.body)}, true
}

func (k *kittyAssembler) forget(id string) {
	delete(k.pending, id)
	for index, candidate := range k.order {
		if candidate == id {
			k.order = append(k.order[:index], k.order[index+1:]...)
			break
		}
	}
}

func (k *kittyAssembler) expire(now time.Time) {
	for len(k.order) > 0 {
		first := k.pending[k.order[0]]
		if first != nil && now.Sub(first.started) < kittyExpiry {
			return
		}
		delete(k.pending, k.order[0])
		k.order = k.order[1:]
	}
}

// noticeRing is the engine's notices, across its sessions.
type noticeRing struct {
	epoch   string
	seq     uint64
	notices []Notice
	// dropped counts notices the rate let through to nobody, for every session.
	dropped uint64
}

func newNoticeRing() noticeRing {
	var id [8]byte
	_, _ = rand.Read(id[:])
	return noticeRing{epoch: hex.EncodeToString(id[:])}
}

// push keeps a notice, making room by dropping the session's oldest when it has
// its share, else the ring's oldest.
func (r *noticeRing) push(notice Notice) {
	r.seq++
	notice.Seq = r.seq
	count, oldest := 0, -1
	for index, existing := range r.notices {
		if existing.Session == notice.Session {
			if oldest < 0 {
				oldest = index
			}
			count++
		}
	}
	if count >= noticesPerSession {
		r.notices = append(r.notices[:oldest], r.notices[oldest+1:]...)
	} else if len(r.notices) >= noticesTotal {
		r.notices = r.notices[1:]
	}
	r.notices = append(r.notices, notice)
}

// after returns the notices with a sequence above after, oldest first, at most
// maxNoticesReply, and the sequence to ask after next time.
func (r *noticeRing) after(after uint64, now time.Time) ([]Notice, uint64) {
	kept := r.notices[:0]
	for _, notice := range r.notices {
		if now.UnixMilli()-notice.At < noticeKeep.Milliseconds() {
			kept = append(kept, notice)
		}
	}
	r.notices = kept
	if after > r.seq {
		// A cursor from before this ring existed (another engine's). Everything
		// here is newer than what that reader saw.
		after = 0
	}
	result := []Notice{}
	next := r.seq
	for _, notice := range r.notices {
		if notice.Seq <= after {
			continue
		}
		if len(result) == maxNoticesReply {
			next = result[len(result)-1].Seq
			break
		}
		result = append(result, notice)
	}
	return result, next
}

// raise records a notice for s, subject to the session's rate. Callers hold e.mu.
func (e *Engine) raise(s *running, text noticeText, now time.Time) {
	title := CleanNoticeText(text.title, NoticeTitleMax)
	body := CleanNoticeText(text.body, NoticeBodyMax)
	if text.source != NoticeBell && title == "" && body == "" {
		return
	}
	if !s.limiter.allow(now) {
		e.notices.dropped++
		return
	}
	e.notices.push(Notice{Session: s.info.ID, At: now.UnixMilli(), Source: text.source, Title: title, Body: body})
}

// noticeOSC turns a captured notification sequence into a notice. Callers hold e.mu.
func (e *Engine) noticeOSC(s *running, captured capturedOSC, now time.Time) {
	var text noticeText
	var ok bool
	switch captured.command {
	case 9:
		text, ok = parseOSC9(captured.payload)
	case 777:
		text, ok = parseOSC777(captured.payload)
	case 99:
		text, ok = s.kitty.add(captured.payload, now)
	}
	if ok {
		e.raise(s, text, now)
	}
}

// bell is the emulator's bell: a BEL in the output that does not end a string.
// Callers hold e.mu (the emulator runs inside the pump's locked write).
func (e *Engine) bell(s *running, now time.Time) {
	if !s.lastInput.IsZero() && now.Sub(s.lastInput) < bellAfterTyping {
		return
	}
	e.raise(s, noticeText{source: NoticeBell}, now)
}

// Notices returns what came after the sequence after, the sequence to ask after
// next, this ring's epoch (a reader that sees it change is talking to another
// engine and starts again from 0), and how many notices the rate dropped.
func (e *Engine) Notices(after uint64) ([]Notice, uint64, string, uint64) {
	e.mu.Lock()
	defer e.mu.Unlock()
	notices, next := e.notices.after(after, time.Now())
	return notices, next, e.notices.epoch, e.notices.dropped
}
