//go:build !windows

package activity

import "golang.org/x/sys/unix"

// Detached says pid leads a session of its own that has no terminal: a daemon.
// Such a process is in no terminal, so the TMUX_PANE or PDMUX_SESSION_ID it
// carries is only what it inherited from whoever started it.
//
// ⚠ CODEX 0.178.0 RUNS EVERY SESSION'S HOOKS FROM ONE SUCH PROCESS. Its first
// session starts `codex app-server` with setsid; that daemon keeps the first
// session's environment (TMUX_PANE, TMUX, PDMUX_SESSION_ID), outlives it, and
// is the parent of the hooks of every later session (measured on Linux,
// docs/AUTOMATION.md §2.2). A CLI in a terminal is never a session leader
// without one: the terminal's shell leads, and its children share its terminal.
// False when the platform cannot say.
func Detached(pid int) bool {
	if pid <= 1 {
		return false
	}
	if sid, err := unix.Getsid(pid); err != nil || sid != pid {
		return false
	}
	table, ok := Snapshot()
	if !ok {
		return false
	}
	proc, ok := table.Proc(pid)
	return ok && proc.TPGID <= 0
}
