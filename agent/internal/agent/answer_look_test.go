package agent

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

func TestAnswerLookRhythm(t *testing.T) {
	start := time.Now()
	asking := func() *activity.Observer {
		observer := activity.NewObserver(activity.Options{Now: time.Now, TranscriptRoots: []string{}})
		observer.LookedAt("$1", activity.Look{Open: true}, start)
		observer.LookedAt("$2", activity.Look{Open: true}, start)
		return observer
	}

	t.Run("[TC-PDAGENT-374] a question open in a session a run holds brings a look a second after the last one began", func(t *testing.T) {
		observer := asking()
		for _, c := range []struct {
			name  string
			held  []string
			ended time.Duration
			delay time.Duration
			look  bool
		}{
			{"no session a run holds: a person's own CLI at a question", nil, 300 * time.Millisecond, 0, false},
			{"a held session with no question", []string{"$3"}, 300 * time.Millisecond, 0, false},
			{"a held session at a question, a quick look", []string{"$1"}, 300 * time.Millisecond, 700 * time.Millisecond, true},
			{"a held session at a question, a slow look", []string{"$1"}, 1600 * time.Millisecond, 0, true},
		} {
			delay, look := nextLook(observer, c.held, start, start.Add(c.ended))
			if delay != c.delay || look != c.look {
				t.Errorf("%s: next look in %v (%v), want %v (%v)", c.name, delay, look, c.delay, c.look)
			}
		}
	})

	t.Run("[TC-PDAGENT-374] keys held in a session a run holds bring a look a quarter second after the last one", func(t *testing.T) {
		observer := asking()
		if typing, _ := observer.ViewerKeys("$1", "1", start.Add(100*time.Millisecond)); typing {
			t.Fatal("a key at an open question must be held")
		}
		if delay, look := nextLook(observer, []string{"$1"}, start, start.Add(150*time.Millisecond)); delay != answerLookDelay || !look {
			t.Errorf("held keys: next look in %v (%v), want %v", delay, look, answerLookDelay)
		}
		if delay, _ := nextLook(observer, []string{"$2"}, start, start.Add(150*time.Millisecond)); delay != 850*time.Millisecond {
			t.Errorf("keys held elsewhere: next look in %v, want the rhythm's 850ms", delay)
		}
	})

	t.Run("[TC-PDAGENT-374] the looks read only the sessions a run holds, every second while its question is open", func(t *testing.T) {
		observer := asking()
		looked := make(chan []string, 8)
		a := &Agent{activity: observer}
		a.early.last = time.Now().Add(time.Hour)
		a.lookAt = func(_ context.Context, _ *activity.Observer, ids []string, _ time.Time) {
			select {
			case looked <- ids:
			default:
			}
		}
		a.dispatched.note("tmux:$1", time.Now())
		defer observer.LookedAt("$1", activity.Look{}, time.Now())
		a.lookSoon()
		for i, wait := range []time.Duration{answerLookDelay, askingLookEvery} {
			select {
			case ids := <-looked:
				if !slices.Equal(ids, []string{"$1"}) {
					t.Fatalf("look %d read %v, want only the held session $1", i+1, ids)
				}
			case <-time.After(wait + time.Second):
				t.Fatalf("look %d did not come", i+1)
			}
		}
	})

	t.Run("[TC-PDAGENT-374] a heartbeat's look that finds a question open in a held session starts the looks", func(t *testing.T) {
		observer := asking()
		looked := make(chan []string, 8)
		a := &Agent{activity: observer}
		a.lookAt = func(_ context.Context, _ *activity.Observer, ids []string, _ time.Time) {
			select {
			case looked <- ids:
			default:
			}
		}
		defer observer.LookedAt("$1", activity.Look{}, time.Now())
		a.keepLooking(time.Now())
		a.dispatched.note("tmux:$1", time.Now())
		a.keepLooking(time.Now())
		select {
		case ids := <-looked:
			if !slices.Equal(ids, []string{"$1"}) {
				t.Fatalf("the look read %v, want only $1", ids)
			}
		case <-time.After(askingLookEvery + time.Second):
			t.Fatal("a question open in a held session must bring the looks")
		}
	})
}
