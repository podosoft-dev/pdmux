package agent

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// answerLookDelay is how long after a key that may close the CLI's question
// the agent looks again: the CLI redraws 41 to 50 ms after a dialog closes
// (Claude Code 2.1.346), so this look sees what the key did.
const answerLookDelay = 250 * time.Millisecond

// viewerKeys passes keys a person typed into a tmux session through a pdmux
// viewer to the observer, which tells an answer to the CLI's own question from
// typing (activity.Observer.ViewerKeys). Typing goes where it always went; an
// answer only hurries the heartbeat of a session a dispatch named, as typing
// does, so the server learns of it soon. Held keys there ask for a look soon;
// elsewhere the next heartbeat's look settles them.
func (a *Agent) viewerKeys(observer *activity.Observer) func(string, string, time.Time) {
	typed := a.typedKey("tmux", tmuxTyped(observer))
	return func(id, data string, at time.Time) {
		if observer == nil {
			typed(id, at)
			return
		}
		typing, look := observer.ViewerKeys(id, data, at)
		if typing {
			typed(id, at)
			return
		}
		if a.dispatched.named("tmux:"+id, at) {
			if look {
				a.lookSoon()
			}
			a.requestHeartbeat()
		}
	}
}

// askingLookEvery is how often looks begin while the CLI's own question is
// open in a session a run holds, so the look before a key stays fresh
// (activity.FreshLook). The rhythm counts from each look's begin: a slow look
// does not stretch it.
const askingLookEvery = time.Second

// lookSoon reads the sessions a run holds once, answerLookDelay from now,
// without sending a heartbeat: the reading settles keys held for a look.
// Requests made while one is pending are the same request.
func (a *Agent) lookSoon() { a.lookIn(answerLookDelay) }

// heldTmux names the tmux sessions a dispatch named within dispatchedFor: the
// sessions a run may hold, as near as the agent knows. Only they bring the
// looks of answer.go, and only they are read by them.
func (d *dispatchedSessions) heldTmux(now time.Time) []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	var ids []string
	for key, at := range d.at {
		if id, ok := strings.CutPrefix(key, "tmux:"); ok && now.Sub(at) < dispatchedFor {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	return ids
}

func (a *Agent) lookIn(delay time.Duration) {
	if a.activity == nil || !a.looking.CompareAndSwap(false, true) {
		return
	}
	time.AfterFunc(delay, func() {
		began := time.Now()
		ids := a.dispatched.heldTmux(began)
		if len(ids) > 0 {
			look := a.lookAt
			if look == nil {
				look = lookAtSessions
			}
			ctx, cancel := context.WithTimeout(context.Background(), AnswerLookTimeout)
			look(ctx, a.activity, ids, began)
			cancel()
		}
		a.looking.Store(false)
		a.afterLook(a.activity, began, time.Now())
	})
}

// afterLook follows a look that began at began. Held keys that became typing
// in a session a run holds go to the server at once, in a heartbeat. Then the
// next look is set (nextLook).
func (a *Agent) afterLook(observer *activity.Observer, began, now time.Time) {
	if observer == nil {
		return
	}
	for _, id := range observer.TakeTurned() {
		if a.dispatched.named("tmux:"+id, now) {
			a.requestHeartbeat()
			break
		}
	}
	if delay, ok := nextLook(observer, a.dispatched.heldTmux(now), began, now); ok {
		a.lookIn(delay)
	}
}

// nextLook says when to look again at the sessions a run holds (held), after a
// look that began at began and ended at now: answerLookDelay after it while
// keys there wait for a look (they came during it), askingLookEvery after its
// BEGIN while the CLI's own question is open there. A person's own CLI left at
// a question in a session no run holds brings no look.
func nextLook(observer *activity.Observer, held []string, began, now time.Time) (time.Duration, bool) {
	switch {
	case observer.Holding(held...):
		return answerLookDelay, true
	case observer.Asking(held...):
		return max(0, askingLookEvery-now.Sub(began)), true
	}
	return 0, false
}

// keepLooking starts the looks of nextLook after a heartbeat's look, which may
// be the first to find a question open in a session a run holds.
func (a *Agent) keepLooking(began time.Time) {
	if a.activity == nil {
		return
	}
	now := time.Now()
	if delay, ok := nextLook(a.activity, a.dispatched.heldTmux(now), began, now); ok {
		a.lookIn(delay)
	}
}

// AnswerLookTimeout bounds one look lookSoon takes: a slow host's look (3 s)
// must still end.
const AnswerLookTimeout = activity.LookLimit - time.Second

// lookAtSessions reads tmux sessions ids alone, not the host: the panes of
// each and what the CLI there shows, for the keys held there (noteAnswers).
// The process table is still read whole; a pane's processes are found in it.
func lookAtSessions(ctx context.Context, observer *activity.Observer, ids []string, began time.Time) {
	observer.LookBegins(began, ids...)
	defer observer.LookEnds(began, ids...)
	pass := observer.Begin()
	tmux := sys.ResolveBinary("tmux", "")
	for _, id := range ids {
		var judged *protocol.MuxActivity
		boxText := false
		if panes, ok := activity.ListSessionPanes(ctx, tmux, id); ok {
			judged, boxText = judgeTmuxSession(ctx, observer, pass, tmux, id, panes)
		}
		noteAnswers(observer, id, judged, boxText, began)
	}
}

// noteAnswers tells the observer what this look at tmux session `id` found and
// writes the answer time onto its activity. The CLI's own question is open when
// an AI profile's session is `waiting`: its hooks hold an ask, or the profile
// read the dialog on the screen. boxText says a pane of the session showed text
// typed in the CLI's input box. Keys held since a key that could close the
// question that turned out to be typing are written onto this activity at once.
//
// ⚠ Look.Field (the cursor in a text field of the dialog itself, where a
// pasted sentence is an answer) is not set: telling that field from the input
// box needs a rule of its own in the AI profiles, which they do not have yet.
// Until then a frame with more than one key in it is typing (activity.oneKey).
func noteAnswers(observer *activity.Observer, id string, judged *protocol.MuxActivity, boxText bool, at time.Time) {
	look := activity.Look{}
	if judged != nil && judged.Profile != nil {
		look.Open = judged.State == activity.StateWaiting
		look.Settled = !boxText && (judged.State == activity.StateBusy || judged.State == activity.StateIdle)
		if judged.HumanInputBy != nil && judged.HumanInputBy.Source == activity.HumanPrompt && judged.HumanInputAt != nil {
			look.PromptAt = *judged.HumanInputAt
		}
	}
	if typedAt := observer.LookedAt(id, look, at); typedAt > 0 && judged != nil {
		seconds := typedAt / 1000
		if judged.HumanInputAt == nil || *judged.HumanInputAt < seconds {
			judged.HumanInputAt = &seconds
			judged.HumanInputBy = &protocol.MuxHumanInput{Source: activity.HumanKeys}
		}
	}
	if judged == nil {
		return
	}
	if answeredAt := observer.TmuxAnsweredAt(id); answeredAt > 0 {
		seconds := answeredAt / 1000
		judged.HumanAnswerAt = &seconds
	}
}
