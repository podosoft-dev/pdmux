package activity

import "time"

// Windows has no terminal foreground process group. Follow only a single
// unambiguous branch of the ConPTY shell. No automation reads this tree.
type displayTree struct {
	names    map[int]string
	children map[int][]int
	started  func(pid int) int64 // Unix nanoseconds, zero if the snapshot cannot be verified
}

func (tree *displayTree) namesFor(pid int, createdAt int64) (shell, program *string) {
	if tree == nil || pid <= 0 || createdAt <= 0 {
		return nil, nil
	}
	born := tree.started(pid)
	// Engine.Open stamps the session after spawning the shell, at second
	// precision. Startup can cross a second boundary. Never accept a PID
	// that first appeared in a later second than the recorded session.
	start := born / int64(time.Second)
	if born <= 0 || start > createdAt || start < createdAt-1 {
		return nil, nil
	}
	shell = displayShell(displayName(tree.names[pid]))
	if shell == nil {
		return nil, nil
	}
	for range 64 {
		children := tree.children[pid]
		if len(children) == 0 {
			return shell, program
		}
		if len(children) != 1 {
			return shell, nil
		}
		pid = children[0]
		started := tree.started(pid)
		if started <= born {
			return shell, nil
		}
		born = started
		name := displayName(tree.names[pid])
		if next := displayShell(name); next != nil {
			shell, program = next, nil
			continue
		}
		program = displayProgram(name)
		// npm launchers can have the actual AI executable as their child.
		if name != "node" && name != "bun" {
			return shell, program
		}
	}
	return shell, nil
}
