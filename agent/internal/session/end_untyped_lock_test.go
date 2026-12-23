package session

import (
	"testing"
	"time"
)

// countingProcess notes at its end how much had been typed in its session by then.
type countingProcess struct {
	*restoreProcess
	typed func() uint64
	atEnd uint64
}

func (p *countingProcess) Kill() { p.atEnd = p.typed(); p.restoreProcess.Kill() }

func TestEndUntypedAtOnce(t *testing.T) {
	// ⚠ THE KEY WAITS BEHIND THE END FOR THE SAME LOCK. A sync.Mutex whose waiters have waited
	// for more than a millisecond hands itself to the next of them on every Unlock, so an end
	// that let go of the lock between its look and its kill would let this key in there, every
	// time. Merely racing the two never showed it: a goroutine that unlocks and locks again
	// nearly always wins.
	t.Run("[TC-PDAUTO-801] no key gets in between the look and the end", func(t *testing.T) {
		ended := 0
		for round := 0; round < 20; round++ {
			var process *countingProcess
			engine := NewEngine(func(int, int, string) (Process, error) {
				process = &countingProcess{restoreProcess: newRestoreProcess(NoProcess)}
				return process, nil
			})
			view, info, err := engine.Open(Request{Action: "create", Name: "race", Cols: 80, Rows: 24})
			if err != nil {
				t.Fatal(err)
			}
			answer, typed := make(chan error, 1), make(chan struct{})
			engine.mu.Lock()
			running := engine.sessions[info.ID]
			// Kill is called under the engine's lock, as the counter is moved.
			process.typed = func() uint64 { return running.inputSeq }
			go func() { answer <- engine.EndUntyped(info.ID) }()
			time.Sleep(3 * time.Millisecond)
			go func() { defer close(typed); _ = view.Apply(Request{Action: "input", Data: "x"}) }()
			time.Sleep(3 * time.Millisecond)
			// The first waiter wakes, finds the lock taken again, and asks for the hand-over.
			engine.mu.Unlock()
			engine.mu.Lock()
			time.Sleep(3 * time.Millisecond)
			engine.mu.Unlock()
			err = <-answer
			<-typed
			switch {
			case err == nil:
				ended++
				if process.atEnd != 0 {
					t.Fatalf("round %d: ended although somebody had typed", round)
				}
			case err.Error() != "SESSION_TYPED": // the key was first, which is as good
				t.Fatal(err)
			}
			view.Close()
			engine.Close()
		}
		if ended == 0 {
			t.Fatal("the end never came first, so nothing was looked at")
		}
	})
}
