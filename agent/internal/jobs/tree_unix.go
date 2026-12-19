//go:build linux || darwin

package jobs

import (
	"context"
	"os"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// processes is the process table; a spec puts one of its own here.
var processes = activity.Processes

// signal sends to this very process, and to no later one with its pid: the handle is
// taken first (a pidfd on Linux), then the start is compared, then the handle is used.
func (p process) signal(sig syscall.Signal) {
	if p.PID <= 1 {
		return
	}
	handle, err := os.FindProcess(p.PID)
	if err != nil {
		return
	}
	defer handle.Release()
	if p.is() {
		_ = handle.Signal(sig)
	}
}

// tree is the processes of one job.
//
// ⚠ A PROCESS CAN LEAVE ITS PARENT, ITS GROUP AND ITS SESSION, so none of the three finds
// a job's processes alone. On Linux every process of a job whose parent ended becomes the
// supervisor's own child (becomeReaper), so what descends from the supervisor is the
// job. Elsewhere, and once the supervisor is gone, it is what descends from a process
// known to be the job's, and what shares a group with one: a group never holds
// processes of two sessions, and a job's sessions hold nobody else's.
type tree struct {
	// self is the supervisor, when it is the one that looks; its descendants are the job.
	// 0 for the agent.
	self int
	// command is the pid of the job's own command, which cmd.Wait asks how it ended.
	command int
	// known are the job's processes seen so far, pid to start.
	known map[int]string
}

// seen is one look at a tree.
type seen struct {
	running []process
	// groups are the process groups of the job, those of its ended processes too.
	groups []int
	// orphans have ended and wait for the supervisor to ask how, as nobody else will.
	orphans []int
}

// look finds the job's processes. ok is false when the process table could not be read,
// which is not "none".
func (t *tree) look() (now seen, ok bool) {
	procs, ok := processes()
	if !ok {
		return seen{}, false
	}
	in, groups := map[int]bool{}, map[int]bool{}
	for found := true; found; {
		found = false
		for _, proc := range procs {
			if in[proc.PID] || proc.PID <= 1 || proc.PID == os.Getpid() {
				continue
			}
			start, known := t.known[proc.PID]
			if (known && start == proc.Start) || in[proc.PPID] || groups[proc.PGID] || (t.self != 0 && proc.PPID == t.self) {
				in[proc.PID], groups[proc.PGID], found = true, true, true
			}
		}
	}
	for _, proc := range procs {
		if !in[proc.PID] {
			continue
		}
		t.known[proc.PID] = proc.Start
		if !proc.Zombie {
			now.running = append(now.running, process{proc.PID, proc.Start})
		} else if t.self != 0 && proc.PPID == t.self && proc.PID != t.command {
			now.orphans = append(now.orphans, proc.PID)
		}
	}
	for group := range groups {
		if group > 1 && group != syscall.Getpgrp() {
			now.groups = append(now.groups, group)
		}
	}
	return now, true
}

// reap asks how the orphans of a look ended. Unasked, each stays in the process table for
// as long as the supervisor runs.
func (now seen) reap() {
	for _, pid := range now.orphans {
		_, _ = unix.Wait4(pid, nil, unix.WNOHANG, nil)
	}
}

// end asks every process of the job to end, ends by force what is left after grace, and
// returns true once none is left. It gives up when ctx ends.
func (t *tree) end(ctx context.Context, grace time.Duration) bool {
	force := time.Now().Add(grace)
	asked := map[process]bool{}
	for empty := 0; ; {
		now, ok := t.look()
		late := time.Since(force)
		for _, member := range now.running {
			switch {
			case late >= 0:
				member.signal(syscall.SIGKILL)
			case !asked[member]:
				asked[member] = true
				member.signal(syscall.SIGTERM)
			}
		}
		if late >= 0 {
			// A program that starts its next self and ends is gone each time its pid is
			// signalled. A group is signalled whole. ⚠ BEFORE reap: until then an ended
			// process keeps its group's number from anybody else.
			for _, group := range now.groups {
				_ = syscall.Kill(-group, syscall.SIGKILL)
			}
		}
		now.reap()

		// ⚠ TWO EMPTY LOOKS IN A ROW where looking is all there is. The table is not read in
		// one moment: a process whose parent ends meanwhile can be connected to nobody in
		// that one look, and a short-lived one can be in none.
		empty++
		if !ok || len(now.running) > 0 {
			empty = 0
		}
		none, sure := false, false
		if t.self != 0 {
			none, sure = childless()
		}
		if none || (!sure && empty == 2) {
			return true
		}
		pause := 50 * time.Millisecond
		if late > 5*time.Second {
			// What a KILL has not ended hangs in the kernel. It is asked for as long as it
			// takes, but not twenty times a second.
			pause = time.Second
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(pause):
		}
	}
}

// endTree ends a job's processes from outside, when its supervisor is gone. false when
// some were left.
func endTree(child process, grace time.Duration) bool {
	ctx, cancel := context.WithTimeout(context.Background(), grace+3*time.Second)
	defer cancel()
	left := tree{known: map[int]string{child.PID: child.Start}}
	return left.end(ctx, grace)
}

// lockFolder locks a host's folder until the file it returns is closed, or this process ends:
// alone is for the one that removes files in it, and nil where another process, or this one,
// has the folder; otherwise it is shared, and waits for a removal to be over. nil also where
// it cannot be locked.
func lockFolder(path string, alone bool) *os.File {
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	how := unix.LOCK_SH
	if alone {
		how = unix.LOCK_EX | unix.LOCK_NB
	}
	for {
		if err = unix.Flock(int(file.Fd()), how); err != unix.EINTR {
			break
		}
	}
	if err != nil {
		_ = file.Close()
		return nil
	}
	return file
}
