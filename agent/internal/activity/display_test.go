package activity

import (
	"strings"
	"testing"
)

func wantDisplay(t *testing.T, wantShell, wantProgram string, shell, program *string) {
	t.Helper()
	name := func(value *string) string {
		if value == nil {
			return ""
		}
		return *value
	}
	if name(shell) != wantShell || name(program) != wantProgram {
		t.Fatalf("got (%q,%q), want (%q,%q)", name(shell), name(program), wantShell, wantProgram)
	}
}

func TestDisplayNames(t *testing.T) {
	t.Run("[TC-PDHOST-131] a foreground program keeps its nearest shell and never makes a nested prompt free", func(t *testing.T) {
		table := fakeTable{procs: []Proc{
			{PID: 10, PPID: 1, PGID: 10, TPGID: 20, Comm: "bash"},
			{PID: 20, PPID: 10, PGID: 20, Comm: "zsh"},
			{PID: 30, PPID: 20, PGID: 30, Comm: "private"},
			{PID: 40, PPID: 20, PGID: 40, Comm: "node"},
			{PID: 50, PPID: 20, PGID: 50, Comm: "vim.basic"},
			{PID: 60, PPID: 999, PGID: 60, Comm: "nvim"},
		}, argv: map[int][]string{40: {"node", "/bin/codex.js"}}}
		pass := NewObserver(Options{Snapshot: table.snapshot}).Begin()
		for _, tc := range []struct {
			fg                    int
			shell, program, state string
		}{
			{0, "zsh", "", StateProgram}, {10, "bash", "", StateShell}, {30, "zsh", "", StateProgram},
			{40, "zsh", "codex", StateUnknown}, {50, "zsh", "vim", StateProgram}, {60, "bash", "", StateProgram},
		} {
			target := Target{Key: "n-a", ShellPID: 10, ForegroundPgid: tc.fg}
			judged := pass.Observe(target)
			shell, program := pass.DisplayNames(target, judged, 0)
			wantDisplay(t, tc.shell, tc.program, shell, program)
			if judged == nil || judged.State != tc.state {
				t.Fatalf("judgment for %d: %+v", tc.fg, judged)
			}
		}
	})

	t.Run("[TC-PDHOST-131] display names are a fixed vocabulary", func(t *testing.T) {
		for _, s := range strings.Fields("bash zsh fish pwsh powershell cmd nu ksh mksh dash tcsh csh ash sh elvish xonsh") {
			wantDisplay(t, s, "", displayShell(displayName("-"+s)), displayProgram(s))
		}
		for _, s := range strings.Fields("claude codex opencode gemini vim nvim nano emacs git ssh docker kubectl tmux python python3 node bun go top htop btop") {
			wantDisplay(t, "", s, displayShell(s), displayProgram(displayName(strings.ToUpper(s)+".EXE")))
		}
		wantDisplay(t, "", "python3", nil, displayProgram(displayName("/bin/python3.14")))
	})
}

func TestDisplayTree(t *testing.T) {
	t.Run("[TC-PDHOST-132] ConPTY requires a live shell and one verified line of descendants", func(t *testing.T) {
		times := map[int]int64{10: 10_000_000_001, 20: 11_000_000_000, 30: 12_000_000_000, 40: 13_000_000_000}
		tree := &displayTree{
			names:    map[int]string{10: "cmd.exe", 20: "PwSh.EXE", 30: "node.exe", 40: "codex.exe"},
			children: map[int][]int{10: {20}, 20: {30}, 30: {40}},
			started:  func(pid int) int64 { return times[pid] },
		}
		pass := &Pass{display: tree, displayRead: true}
		check := func(at int64, shell, program string) {
			t.Helper()
			target := Target{ShellPID: 10}
			if pass.Observe(target) != nil {
				t.Fatal("display snapshot used for automation")
			}
			s, p := pass.DisplayNames(target, nil, at)
			wantDisplay(t, shell, program, s, p)
		}
		check(10, "pwsh", "codex")
		check(0, "", "")
		check(9, "", "")
		check(11, "pwsh", "codex")
		check(12, "", "")
		tree.children[20] = []int{30, 40}
		check(10, "pwsh", "")
		tree.children[20] = []int{30}
		times[30] = 0
		check(10, "pwsh", "")
		times[30] = 9_000_000_000
		check(10, "pwsh", "")
		times[30] = 12_000_000_000
		tree.names[30] = "unknown.exe"
		check(10, "pwsh", "")
		delete(tree.children, 10)
		check(10, "cmd", "")
		times[10] = 0
		check(10, "", "")
	})
}
