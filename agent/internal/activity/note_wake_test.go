//go:build linux || darwin

package activity

import (
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const wakeKey = "n-11111111-1111-4111-8111-111111111111"

func TestTellByWake(t *testing.T) {
	at := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	note := func(second int) NoteMark {
		return NoteMark{Unread: 1, NewestAt: at.Add(time.Duration(second) * time.Second).UnixMilli()}
	}
	fresh := func(t *testing.T) *HookStore { return &HookStore{Dir: filepath.Join(t.TempDir(), "activity")} }

	t.Run("[TC-PDCOORD-335] ten calls in an hour go at once, then one every ten minutes, and it never stops", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "activity")
		var calls []time.Duration
		// A note every ten seconds for six hours, with nobody there. A new store each time: what
		// it goes by is on the disk, as after a restart.
		for second := 0; second < 6*3600; second += 10 {
			now := at.Add(time.Duration(second) * time.Second)
			if tell, _ := (&HookStore{Dir: dir}).TellByWake(wakeKey, note(second+1), 0, now); tell {
				calls = append(calls, now.Sub(at))
			}
		}
		if len(calls) < 10 || calls[9] != 90*time.Second {
			t.Fatalf("the first ten did not go at once: %v", calls)
		}
		if calls[10] != 90*time.Second+WakeSlow {
			t.Errorf("the eleventh went at %s", calls[10])
		}
		for i, call := range calls {
			if i > 0 && call-calls[i-1] > WakeSlow {
				t.Errorf("nothing for %s before %s", call-calls[i-1], call)
			}
			if i >= WakeBurst && call-calls[i-1] < WakeSlow && call-calls[i-WakeBurst] < time.Hour {
				t.Errorf("the call at %s came %s after the last, with ten in the hour", call, call-calls[i-1])
			}
		}
		if last := calls[len(calls)-1]; last < 6*time.Hour-WakeSlow {
			t.Errorf("the last call was at %s", last)
		}
	})

	t.Run("[TC-PDCOORD-335] a held note is told with the next ones when its turn comes, and a person's input starts the count over", func(t *testing.T) {
		store := fresh(t)
		for i := range WakeBurst {
			if tell, _ := store.TellByWake(wakeKey, note(i+1), 0, at.Add(time.Duration(i)*time.Second)); !tell {
				t.Fatalf("call %d was held", i+1)
			}
		}
		now := at.Add(time.Minute)
		tell, later := store.TellByWake(wakeKey, note(30), 0, now)
		if tell || later != WakeSlow-51*time.Second {
			t.Fatalf("the eleventh: %v, later %s", tell, later)
		}
		if tell, _ := store.TellByWake(wakeKey, note(30), 0, now.Add(later)); !tell {
			t.Fatal("the held note was lost")
		}
		typed := now.Add(later).UnixMilli()
		for i := range WakeBurst {
			if tell, _ := store.TellByWake(wakeKey, note(1000+i), typed, now.Add(later)); !tell {
				t.Fatalf("call %d after a person typed was held", i+1)
			}
		}
		if tell, _ := store.TellByWake(wakeKey, note(2000), typed, now.Add(later)); tell {
			t.Error("the same input started the count over twice")
		}
	})

	t.Run("[TC-PDCOORD-337] what one means told the other does not tell again, also from another process", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "activity")
		store := func() *HookStore { return &HookStore{Dir: dir} }
		if !store().TellByHook(wakeKey, note(1), false) {
			t.Fatal("the hook did not tell")
		}
		if tell, _ := store().TellByWake(wakeKey, note(1), 0, at); tell {
			t.Error("the waiter told what the hook had told")
		}
		if tell, _ := store().TellByWake(wakeKey, note(2), 0, at); !tell {
			t.Error("the waiter did not tell a later note")
		}
		if store().TellByHook(wakeKey, note(2), false) {
			t.Error("the hook told what the waiter had told")
		}
		if tell, _ := store().TellByWake(wakeKey, NoteMark{}, 0, at); tell {
			t.Error("told of no note")
		}
	})

	t.Run("[TC-PDCOORD-337] of many that ask at one moment, one tells", func(t *testing.T) {
		store := fresh(t)
		var told atomic.Int32
		var all sync.WaitGroup
		for i := range 16 {
			all.Go(func() {
				if i%2 == 0 && store.TellByHook(wakeKey, note(1), false) {
					told.Add(1)
				} else if i%2 == 1 {
					if tell, _ := store.TellByWake(wakeKey, note(1), 0, at); tell {
						told.Add(1)
					}
				}
			})
		}
		all.Wait()
		if told.Load() != 1 {
			t.Errorf("told %d times", told.Load())
		}
	})
}
