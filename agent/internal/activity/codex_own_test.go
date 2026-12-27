package activity

import (
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// TestCodexOwnServer looks at the terminal of a chat's Codex, whose server runs beside it
// (internal/codexown) and started first.
func TestCodexOwnServer(t *testing.T) {
	key := NativeKey("c110bcad-fa13-440e-a3b1-7849f201ca84")
	const shell, command, keeper, server, codex = 100, 200, 201, 202, 203
	argv := map[int][]string{
		shell:   {"-bash"},
		command: {"/opt/pdmux/bin/pdmux-agent", "codex-chat", "codex"},
		keeper:  {"/opt/pdmux/bin/pdmux-agent", "codex-chat-server", "/tmp/p/1-a.sock", "/x/codex"},
		server:  {"/x/codex", "app-server", "--listen", "unix:///tmp/p/1-a.sock"},
		codex:   {"/x/codex", "--remote", "unix:///tmp/p/1-a.sock"},
	}
	terminal := func(running ...int) (*Pass, Target) {
		procs := []Proc{{PID: shell, PPID: 1, PGID: shell, TPGID: command, Comm: "bash"}}
		for _, pid := range running {
			comm, parent := "pdmux-agent", command
			switch pid {
			case command:
				parent = shell
			case server:
				comm, parent = "codex", keeper
			case codex:
				comm = "codex"
			}
			procs = append(procs, Proc{PID: pid, PPID: parent, PGID: command, TPGID: command, Comm: comm})
		}
		store := &HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		now := time.Now().UnixMilli()
		if err := store.Write(key, HookRecord{Adapter: "codex", State: StateBusy, PID: server, Conversation: "c1", ConversationAt: now, At: now}); err != nil {
			t.Fatal(err)
		}
		o := NewObserver(Options{Hooks: store})
		return &Pass{o: o, ok: true, at: time.Now(), table: newSnapshot(procs, func(pid int) []string { return argv[pid] })}, Target{Key: key, ShellPID: shell, ForegroundPgid: command}
	}

	t.Run("[TC-PDCOORD-401] the Codex in front is the one that shows itself, and the hooks of its server are its own", func(t *testing.T) {
		pass, target := terminal(command, keeper, server, codex)
		if got := pass.FrontAI(target); got != codex {
			t.Errorf("in front is %d", got)
		}
		if !slices.Contains(pass.FrontGroup(target), server) {
			t.Error("the process that the hooks name is not of the CLI")
		}
		seen := pass.Observe(target)
		if seen == nil || seen.Profile == nil || *seen.Profile != "codex" || seen.State != StateBusy || seen.Conversation == nil || seen.Conversation.ID != "c1" {
			t.Errorf("%+v", seen)
		}
	})

	t.Run("[TC-PDCOORD-401] a server that waits for its Codex is no CLI with a screen", func(t *testing.T) {
		pass, target := terminal(command, keeper, server)
		if got := pass.FrontAI(target); got != 0 {
			t.Errorf("in front is %d", got)
		}
		if seen := pass.Observe(target); seen == nil || seen.Profile != nil || seen.State != StateProgram {
			t.Errorf("%+v", seen)
		}
	})

	t.Run("[TC-PDCOORD-401] a Codex that a person started is seen as before", func(t *testing.T) {
		argv[codex] = []string{"node", "/usr/bin/codex", "--no-daemon"}
		pass, target := terminal(command, codex)
		if got := pass.FrontAI(target); got != codex {
			t.Errorf("in front is %d", got)
		}
	})
}
