package term

import (
	"sync"
	"time"
)

// finishMargin is what FinishKills allows past killGrace for a program that was just ended by force.
const finishMargin = time.Second

// killed is every terminal this process has killed whose program has not ended yet.
var killed = struct {
	sync.Mutex
	programs map[*ending]struct{}
}{programs: make(map[*ending]struct{})}

// ending is one program a Kill is ending.
type ending struct {
	// hangUp tells the program that its terminal is going; nil where Kill did that.
	hangUp func()
	// ended closes once the program has been waited for.
	ended <-chan struct{}
}

// track notes a killed program until it has ended.
func track(program *ending) {
	killed.Lock()
	killed.programs[program] = struct{}{}
	killed.Unlock()
	go func() {
		<-program.ended
		killed.Lock()
		delete(killed.programs, program)
		killed.Unlock()
	}()
}

// FinishKills returns once every terminal this process killed has ended. Call it last, before the
// process exits: Kill ends a program that ignores it after killGrace, on a timer that would die
// with the process, and the program would run on with nobody able to reach it.
//
// With nothing killed, or all of it ended, it returns at once. A shell at its prompt ignores
// SIGTERM and used to end with this process, when its terminal hung up; it is told so here, so
// it still saves its history and nobody waits for it. Only a program that ignores that as well
// takes the rest of killGrace.
func FinishKills() {
	deadline := time.NewTimer(killGrace + finishMargin)
	defer deadline.Stop()
	for {
		killed.Lock()
		programs := make([]*ending, 0, len(killed.programs))
		for program := range killed.programs {
			select {
			case <-program.ended:
			default:
				programs = append(programs, program)
			}
		}
		killed.Unlock()
		if len(programs) == 0 {
			return
		}
		for _, program := range programs {
			if program.hangUp != nil {
				program.hangUp()
			}
		}
		for _, program := range programs {
			select {
			case <-program.ended:
			case <-deadline.C:
				// Not even a forced end reached it: it stands in the kernel, and waiting on does not help.
				return
			}
		}
	}
}
