package activity

import "time"

const (
	// ownPromptMargin is how far outside the agent's own submitting a prompt the
	// hook reports may be stamped and still be the agent's.
	ownPromptMargin = 2 * time.Second
	// ownWindowsMax bounds the windows remembered per terminal.
	ownWindowsMax = 32
	// ownMarkGrace is how long a prompt known to be the agent's is remembered
	// after the record last held it. Passes overlap (a heartbeat's and a
	// dispatch's look): one that read the record before a prompt pushed the
	// oldest out of it may judge after one that read it since. A pass lasts
	// seconds.
	ownMarkGrace = time.Minute
	// ownForget is how long a terminal's own prompts outlive their last use.
	// Longer than forgetAfter: a terminal tmux does not list for a while comes
	// back with the same record.
	ownForget = 24 * time.Hour
)

type window struct{ from, to time.Time }

// ownPrompts is what dispatches submitted into one terminal.
//
// ⚠ A VERDICT IS KEPT, NOT REACHED AGAIN. The record holds a run's last prompts
// for as long as the CLI lives, every pass judges all of them, and a window is
// forgotten ten minutes after it closed. Judged by the windows alone, the prompt
// a dispatch had submitted became a person's at the next dispatch ten minutes
// later: the lease stopped, and the run with it, with nobody at the keyboard
// (2026-12-16).
//
// It is kept per terminal and not in `remembered`, which goes after ten minutes
// unseen and belongs to one run of the CLI as the process table shows it. A new
// run's record starts empty, so the old run's prompts leave by themselves.
type ownPrompts struct {
	// windows are the times a dispatch was submitting; to is zero while it is.
	windows []*window
	// marks are the record's prompts found to be a dispatch's, and when a pass
	// last saw each in the record.
	marks map[PromptMark]time.Time
	// used is the last dispatch, or the last pass that read the record.
	used time.Time
}

// OwnPrompt marks the start of a prompt the agent submits itself into the
// terminal key; the returned function marks its end. A prompt the hooks report
// within ownPromptMargin of such a window is the agent's, not a person's.
func (o *Observer) OwnPrompt(key string) (done func()) {
	o.mu.Lock()
	defer o.mu.Unlock()
	now := o.now()
	own := o.own[key]
	if own == nil {
		own = &ownPrompts{marks: make(map[PromptMark]time.Time)}
		o.own[key] = own
	}
	var kept []*window
	for _, w := range own.windows {
		if w.to.IsZero() || now.Sub(w.to) < forgetAfter {
			kept = append(kept, w)
		}
	}
	if len(kept) >= ownWindowsMax {
		kept = kept[len(kept)-ownWindowsMax+1:]
	}
	opened := &window{from: now}
	own.windows, own.used = append(kept, opened), now
	return func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		// By the window itself, not by its place: another dispatch may have
		// forgotten older ones since, and a window left open takes every later
		// prompt for the agent's.
		opened.to = o.now()
	}
}

// judge settles which of the record's prompts are a dispatch's, while the window
// that tells is still there; has says so afterwards. The caller holds the
// observer's lock. A nil ownPrompts (no dispatch ever came) has none.
func (own *ownPrompts) judge(marks []PromptMark, now time.Time) {
	if own == nil {
		return
	}
	for _, mark := range marks {
		if own.has(mark) || own.during(mark.At, now) {
			own.marks[mark] = now
		}
	}
	for mark, seen := range own.marks {
		if now.Sub(seen) > ownMarkGrace {
			delete(own.marks, mark)
		}
	}
	own.used = now
}

// has is whether mark was judged a dispatch's.
func (own *ownPrompts) has(mark PromptMark) bool {
	if own == nil {
		return false
	}
	_, known := own.marks[mark]
	return known
}

// during is whether atMs falls within ownPromptMargin of a window.
func (own *ownPrompts) during(atMs int64, now time.Time) bool {
	at := time.UnixMilli(atMs)
	for _, w := range own.windows {
		to := w.to
		if to.IsZero() {
			to = now
		}
		if !at.Before(w.from.Add(-ownPromptMargin)) && !at.After(to.Add(ownPromptMargin)) {
			return true
		}
	}
	return false
}
