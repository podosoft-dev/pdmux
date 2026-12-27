//go:build !windows

package codexown

import (
	"errors"
	"slices"
	"syscall"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// end ends every program that was started with the address of socket: the server, the Codex
// connected to it, and what an installed codex runs in turn. Then it ends the commands that the
// server ran. all is whether a server was there to look at and nothing seen below it runs on.
//
// ⚠ FOUND BY THE ADDRESS, which no other process has, and not by a pid that was kept: a launcher
// of Codex can end before the program it started, and a pid can come to be another's. Asked
// twice, as a server may wait for the turn that runs the first time.
//
// ⚠ ASKED TWICE, A SERVER CAN LEAVE THE COMMAND OF ITS TURN BEHIND (0.180.0): on macOS 27.3.1 it
// did both times, on Linux once in 14. Linux signals a command when its server ends, but only the
// first process of it, and macOS none. A Codex without a server, on /quit, kills the process
// group of each command. The same groups are ended here, however this Codex ended. What left its
// group (setsid, a daemon) goes on in both.
func end(socket string) (all bool) {
	w := work{address: scheme + socket, seen: map[int]string{}, groups: map[int]bool{}}
	// The first look is before the first signal: once the server is gone, nothing tells its
	// commands from anybody's.
	with, ok := w.look()
	for _, by := range []syscall.Signal{syscall.SIGTERM, syscall.SIGTERM, syscall.SIGKILL} {
		for _, pid := range with {
			_ = syscall.Kill(pid, by)
		}
		for until := time.Now().Add(endsIn); (!ok || len(with) > 0) && time.Now().Before(until); {
			time.Sleep(20 * time.Millisecond)
			with, ok = w.look()
		}
	}
	if !w.served {
		return false
	}
	for _, by := range []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL} {
		groups, left := w.left()
		// Nothing to signal, so nothing to wait for. nil is that nobody could look.
		if groups != nil && len(groups) == 0 {
			return !left
		}
		for group, members := range groups {
			// macOS can deny the group and allow its members. No test: that cannot be brought about.
			if errors.Is(syscall.Kill(-group, by), syscall.EPERM) {
				for _, pid := range members {
					_ = syscall.Kill(pid, by)
				}
			}
		}
		for until := time.Now().Add(endsIn); time.Now().Before(until); time.Sleep(20 * time.Millisecond) {
			if _, left := w.left(); !left {
				return true
			}
		}
	}
	_, left := w.left()
	return !left
}

// work is what the server with an address runs, as far as it was seen while the server lived. A
// command that it starts between the last look and its end is missed.
type work struct {
	address string
	served  bool
	// seen is when each process below the server started. ⚠ A PID ALONE IS NOT ENOUGH: it can
	// be another's by the time it is signalled.
	seen map[int]string
	// groups are the process groups that the server started its commands in.
	groups map[int]bool
}

// look adds what is below the server now, and answers the processes with the address.
func (w *work) look() (with []int, ok bool) {
	list, ok := activity.Processes()
	if !ok {
		return nil, false
	}
	children, own := map[int][]activity.Proc{}, map[int]bool{}
	var queue []activity.Proc
	byPID := map[int]activity.Proc{}
	for _, proc := range list {
		byPID[proc.PID] = proc
		if proc.Zombie {
			continue
		}
		children[proc.PPID] = append(children[proc.PPID], proc)
		argv := activity.ArgvOf(proc.PID)
		at := slices.Index(argv, w.address)
		if at < 0 {
			continue
		}
		with = append(with, proc.PID)
		if at > 0 && argv[at-1] == "--listen" {
			w.served = true
			own[proc.PGID] = true
			queue = append(queue, proc)
		}
	}
	// The groups of who started the server, up to the shell and beyond, are nobody's to end.
	above := map[int]bool{}
	for _, proc := range queue {
		for up, ok := byPID[proc.PPID]; ok; up, ok = byPID[up.PPID] {
			above[up.PGID] = true
			// Once each, as below.
			delete(byPID, up.PID)
		}
	}
	for ; len(queue) > 0; queue = queue[1:] {
		parent := queue[0]
		below := children[parent.PID]
		// Once each, also where the table was read while it changed.
		delete(children, parent.PID)
		for _, child := range below {
			if slices.Contains(with, child.PID) {
				continue
			}
			w.seen[child.PID] = child.Start
			// ⚠ ONLY A GROUP RIGHT BELOW THE SERVER'S: one that a command made is that
			// command's own, which a Codex without a server leaves alone too.
			if own[parent.PGID] && !own[child.PGID] && !above[child.PGID] && child.PGID > 1 {
				w.groups[child.PGID] = true
			}
			queue = append(queue, child)
		}
	}
	w.members(list)
	return with, true
}

// left is whether anything that was seen runs on, and which of it is in a group of the server's
// commands. groups is nil when nobody could look.
func (w *work) left() (groups map[int][]int, alive bool) {
	list, ok := activity.Processes()
	if !ok {
		return nil, true
	}
	return w.members(list), slices.ContainsFunc(list, w.knows)
}

// knows is whether proc runs and was seen before, and is not a later one with its number.
func (w *work) knows(proc activity.Proc) bool {
	start, seen := w.seen[proc.PID]
	return seen && start == proc.Start && !proc.Zombie
}

// members are the processes in each group of the server's commands, all of them seen from now on.
//
// ⚠ NOT ONLY THOSE BELOW THE SERVER: in "(a &); b" nothing leads from the server to a, and once b
// has ended nothing else tells that the group was a command's. The number of a group can be given
// again too: it is the same one for as long as somebody who was seen in it lives.
func (w *work) members(list []activity.Proc) map[int][]int {
	groups := map[int][]int{}
	for _, proc := range list {
		if w.groups[proc.PGID] && w.knows(proc) {
			groups[proc.PGID] = nil
		}
	}
	for _, proc := range list {
		if _, ours := groups[proc.PGID]; ours && !proc.Zombie {
			groups[proc.PGID] = append(groups[proc.PGID], proc.PID)
			w.seen[proc.PID] = proc.Start
		}
	}
	return groups
}
