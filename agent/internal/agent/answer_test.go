package agent

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestNoteAnswers(t *testing.T) {
	t.Run("[TC-PDAGENT-361] the activity frame carries the answer apart from typing, in whole seconds", func(t *testing.T) {
		start := time.UnixMilli(1_797_000_000_500)
		observer := activity.NewObserver(activity.Options{Now: func() time.Time { return start }, TranscriptRoots: []string{}})
		profile := "claude"
		asking := &protocol.MuxActivity{State: activity.StateWaiting, Source: activity.SourceHook, Profile: &profile}
		noteAnswers(observer, "$1", asking, false, false, start)
		observer.ViewerKeys("$1", "\r", start.Add(time.Second))
		next := &protocol.MuxActivity{State: activity.StateWaiting, Source: activity.SourceHook, Profile: &profile}
		noteAnswers(observer, "$1", next, false, false, start.Add(1500*time.Millisecond))
		if next.HumanInputAt != nil || next.HumanAnswerAt == nil || *next.HumanAnswerAt != start.Add(time.Second).Unix() {
			t.Fatalf("an answer: humanInputAt %v humanAnswerAt %v", next.HumanInputAt, next.HumanAnswerAt)
		}
		// Held keys that turn out to be typing (text in the input box) are on the same look's frame, as keys.
		observer.ViewerKeys("$1", "\r", start.Add(2*time.Second))
		observer.ViewerKeys("$1", "x", start.Add(2100*time.Millisecond))
		busy := &protocol.MuxActivity{State: activity.StateBusy, Source: activity.SourceHook, Profile: &profile}
		noteAnswers(observer, "$1", busy, true, false, start.Add(2500*time.Millisecond))
		if busy.HumanInputAt == nil || *busy.HumanInputAt != start.Add(2100*time.Millisecond).Unix() || busy.HumanInputBy == nil || busy.HumanInputBy.Source != activity.HumanKeys {
			t.Fatalf("typing after the answer: humanInputAt %v by %v", busy.HumanInputAt, busy.HumanInputBy)
		}
		// A program that is not an AI CLI never asks: keys there are typing.
		shell := &protocol.MuxActivity{State: activity.StateShell, Source: activity.SourceProcess}
		noteAnswers(observer, "$2", shell, false, false, start)
		if typing, _ := observer.ViewerKeys("$2", "\r", start.Add(time.Second)); !typing || shell.HumanAnswerAt != nil {
			t.Fatal("a key in a shell must be typing")
		}
	})

	t.Run("[TC-PDAGENT-364] a look maps the screen and the hooks onto the held keys, and a closing key asks for one soon", func(t *testing.T) {
		start := time.UnixMilli(1_797_000_000_500)
		profile := "claude"
		frame := func(state string) *protocol.MuxActivity {
			return &protocol.MuxActivity{State: state, Source: activity.SourceHook, Profile: &profile}
		}
		var observer *activity.Observer
		held := func(look *protocol.MuxActivity, boxText bool) *protocol.MuxActivity {
			observer = activity.NewObserver(activity.Options{Now: func() time.Time { return start }, TranscriptRoots: []string{}})
			noteAnswers(observer, "$1", frame(activity.StateWaiting), false, false, start)
			observer.ViewerKeys("$1", "1", start.Add(100*time.Millisecond))
			observer.ViewerKeys("$1", "\r", start.Add(300*time.Millisecond))
			noteAnswers(observer, "$1", look, boxText, false, start.Add(600*time.Millisecond))
			return look
		}
		for _, state := range []string{activity.StateBusy, activity.StateIdle} {
			if got := held(frame(state), false); got.HumanInputAt != nil || got.HumanAnswerAt == nil {
				t.Fatalf("%s with an empty box: humanInputAt %v humanAnswerAt %v", state, got.HumanInputAt, got.HumanAnswerAt)
			}
			if got := held(frame(state), true); got.HumanInputAt == nil {
				t.Fatalf("%s with text in the box must be typing", state)
			}
		}
		prompted := frame(activity.StateBusy)
		promptAt := start.Add(300 * time.Millisecond).Unix()
		prompted.HumanInputAt, prompted.HumanInputBy = &promptAt, &protocol.MuxHumanInput{Source: activity.HumanPrompt}
		if held(prompted, false); observer.TmuxTypedAt("$1") != start.Add(100*time.Millisecond).UnixMilli() {
			t.Fatalf("a prompt submitted since must make the held keys typing, typed at %d", observer.TmuxTypedAt("$1"))
		}
		shell := &protocol.MuxActivity{State: activity.StateShell, Source: activity.SourceProcess}
		if got := held(shell, false); got.HumanInputAt == nil {
			t.Fatal("a look that is not of the CLI must make the held keys typing")
		}

		looked := make(chan struct{}, 4)
		observer = activity.NewObserver(activity.Options{Now: func() time.Time { return start }, TranscriptRoots: []string{}})
		a := &Agent{activity: observer}
		a.early.last = time.Now().Add(time.Hour)
		a.lookAt = func(context.Context, *activity.Observer, []string, time.Time) {
			select {
			case looked <- struct{}{}:
			default:
			}
		}
		// Only a session a run holds brings a look (nextLook).
		a.dispatched.note("tmux:$1", time.Now())
		defer observer.LookedAt("$1", activity.Look{}, time.Now())
		// The look before the key must be fresh (activity.FreshLook): this one is now.
		noteAnswers(observer, "$1", frame(activity.StateWaiting), false, false, time.Now())
		keys := a.viewerKeys(observer)
		// An arrow is held too (review of #69): in an input box the question left it recalls an old prompt.
		keys("$1", "\x1b[B", time.Now())
		select {
		case <-looked:
		case <-time.After(4 * answerLookDelay):
			t.Fatal("a key that may close the question must bring a look within answerLookDelay")
		}
	})
}

// heartbeatPending: a heartbeat was asked for and has not gone yet. Tests set
// early.last an hour ahead, so it stays pending; this stops it.
func heartbeatPending(a *Agent) bool {
	a.early.mu.Lock()
	defer a.early.mu.Unlock()
	if a.early.timer == nil {
		return false
	}
	a.early.timer.Stop()
	a.early.timer = nil
	return true
}

func TestAnswerLooks(t *testing.T) {
	t.Run("[TC-PDAGENT-369] held keys a look makes typing ask for a heartbeat at once in a session a run holds", func(t *testing.T) {
		start := time.Now()
		turned := func() *activity.Observer {
			observer := activity.NewObserver(activity.Options{Now: time.Now, TranscriptRoots: []string{}})
			observer.LookedAt("$1", activity.Look{Open: true}, start)
			observer.ViewerKeys("$1", "1", start.Add(100*time.Millisecond))
			observer.LookedAt("$1", activity.Look{}, start.Add(300*time.Millisecond))
			return observer
		}
		a := &Agent{}
		a.early.last = start.Add(time.Hour)
		a.afterLook(turned(), start, start.Add(400*time.Millisecond))
		if heartbeatPending(a) {
			t.Fatal("a session no dispatch named must not hurry the heartbeat")
		}
		a.dispatched.note("tmux:$1", start)
		a.afterLook(turned(), start, start.Add(400*time.Millisecond))
		if !heartbeatPending(a) {
			t.Fatal("typing found by a look in a held session must ask for a heartbeat")
		}
	})

	t.Run("[TC-PDAGENT-369] a hook record that changes brings a look while a dispatch named a session", func(t *testing.T) {
		dir := t.TempDir()
		looked := make(chan struct{}, 8)
		a := &Agent{activity: activity.NewObserver(activity.Options{Now: time.Now, TranscriptRoots: []string{}})}
		a.early.last = time.Now().Add(time.Hour)
		a.lookAt = func(context.Context, *activity.Observer, []string, time.Time) {
			select {
			case looked <- struct{}{}:
			default:
			}
		}
		a.dispatched.note("tmux:$1", time.Now())
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		go a.watchActivity(ctx, dir)
		time.Sleep(300 * time.Millisecond)
		if err := os.WriteFile(filepath.Join(dir, "1.json"), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		select {
		case <-looked:
		case <-time.After(activityPollInterval + 4*answerLookDelay):
			t.Fatal("a changed hook record must bring a look")
		}
	})

	t.Run("[TC-PDAGENT-369] a pane whose screen was not read counts as text in the input box", func(t *testing.T) {
		observer := activity.NewObserver(activity.Options{Now: time.Now, TranscriptRoots: []string{}})
		if !boxShows(observer, "%9") {
			t.Fatal("an unread screen may hide text: it must count as text")
		}
	})
}
