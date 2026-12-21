package sys

import "testing"

// The words are tmux 3.4's own, read on 2026-12-20. Every failure ends with 1.
func TestTmuxSaysNone(t *testing.T) {
	for _, c := range []struct {
		name   string
		result Result
		none   bool
	}{
		{"no such session", Result{Code: 1, Stderr: "can't find session: $99\n"}, true},
		{"no such window", Result{Code: 1, Stderr: "can't find window: @99\n"}, true},
		{"no such pane", Result{Code: 1, Stderr: "can't find pane: %99\n"}, true},
		{"no server on the socket", Result{Code: 1, Stderr: "no server running on /tmp/tmux-1000/default\n"}, true},
		{"no socket", Result{Code: 1, Stderr: "error connecting to /tmp/tmux-1000/default (No such file or directory)\n"}, true},
		{"another user's socket", Result{Code: 1, Stderr: "error connecting to /tmp/tmux-0/default (Permission denied)\n"}, false},
		{"a server that broke off", Result{Code: 1, Stderr: "server exited unexpectedly\n"}, false},
		{"a command tmux does not know", Result{Code: 1, Stderr: "unknown command: list-pane\n"}, false},
		{"a missing client", Result{Code: 1, Stderr: "can't find client: /dev/pts/9\n"}, false},
		{"no word", Result{Code: 1}, false},
		{"stopped in the middle of the words", Result{Code: -1, TimedOut: true, Stderr: "can't find session: $99\n"}, false},
		{"it did what it was asked", Result{Stdout: "$1\n"}, false},
	} {
		t.Run("[TC-PDAUTO-692] a failed tmux is told from one that says there is none: "+c.name, func(t *testing.T) {
			if got := TmuxSaysNone(c.result); got != c.none {
				t.Errorf("said %v", got)
			}
		})
	}
}
