//go:build unix

package cli

import (
	"os"
	"path/filepath"
	"testing"
)

// An agent with hooks off beside one with hooks on, in one account: `install --no-hooks` for a
// second agent is a documented way to run one. The host's switch is this agent's, not the
// account's, so it must not take out what the other one keeps.
func TestHooksOffBesideAnother(t *testing.T) {
	// second is another agent of the account, with its own file and config.
	second := func(h *autoHost) *HookReporter {
		agent := h.agent()
		agent.Executable = filepath.Join(h.home, "second", "pdmux-agent")
		agent.ConfigPath = filepath.Join(h.home, ".config", "pdmux", "agent-second.json")
		return agent
	}
	// offAgent is the second agent switched off by its host, or by its organization when
	// refused: the server it reports to is not the first agent's.
	offAgent := func(h *autoHost, refused bool) (*HookReporter, string) {
		agent := second(h)
		if refused {
			return agent, reasonOffOrg
		}
		agent.Off = true
		return agent, reasonOffHost
	}
	setUp := func(t *testing.T) *autoHost {
		h := newAutoHost(t)
		h.program(second(h).Executable)
		writeFileAt(t, second(h).ConfigPath, "{}\n", 0o600)
		return h
	}
	there := func(t *testing.T, path string) {
		t.Helper()
		if _, err := os.Lstat(path); err != nil {
			t.Fatalf("%s is gone: %v", path, err)
		}
	}
	gone := func(t *testing.T, path string) {
		t.Helper()
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Fatalf("%s is still there", path)
		}
	}
	out := func(t *testing.T, h *autoHost, provider, root string) []string {
		t.Helper()
		ledger, err := readLedger(h.home)
		if err != nil {
			t.Fatal(err)
		}
		return ledger.place(provider, root).Out
	}
	claude := claudeAt("2.1.348")
	opencode := programsAt(map[string]string{"opencode": "1.19.6"})

	t.Run("[TC-PDAGENT-495] an agent with hooks off leaves the folder another agent of the account wrote, and the ledger, however often the two take turns", func(t *testing.T) {
		for _, refused := range []bool{false, true} {
			h := setUp(t)
			h.run(h.agent(), claude, false, "claude")
			if len(h.events()) == 0 {
				t.Fatal("the agent with hooks on installed nothing")
			}
			before := treeOf(t, h.home)
			for range 5 {
				agent, reason := offAgent(h, refused)
				h.wantReason(h.run(agent, claude, refused, "claude"), reason)
				there(t, h.folder())
				h.run(h.agent(), claude, false, "claude")
			}
			h.wantNothing(before)
			if got := out(t, h, "claude", h.claude); len(got) > 0 {
				t.Fatalf("the ledger says %v took them out", got)
			}
		}
	})

	t.Run("[TC-PDAGENT-496] an agent with hooks off still takes out, once, a folder it wrote last, or one whose writer is no longer set up here", func(t *testing.T) {
		for _, refused := range []bool{false, true} {
			// It wrote the folder last.
			h := setUp(t)
			h.run(second(h), claude, false, "claude")
			agent, reason := offAgent(h, refused)
			h.wantReason(h.run(agent, claude, refused, "claude"), reason)
			gone(t, h.folder())
			if got := out(t, h, "claude", h.claude); len(got) != 1 || got[0] != agent.ConfigPath {
				t.Fatalf("out %v", got)
			}
			// The agent with hooks on puts them back, and they stay.
			h.run(h.agent(), claude, false, "claude")
			there(t, h.folder())
			before := treeOf(t, h.home)
			for range 3 {
				agent, _ := offAgent(h, refused)
				h.run(agent, claude, refused, "claude")
				h.run(h.agent(), claude, false, "claude")
			}
			h.wantNothing(before)

			// The agent that wrote it is no longer set up: its config file is gone.
			h = setUp(t)
			h.run(h.agent(), claude, false, "claude")
			if err := os.Remove(h.config()); err != nil {
				t.Fatal(err)
			}
			agent, _ = offAgent(h, refused)
			h.run(agent, claude, refused, "claude")
			gone(t, h.folder())
			if got := out(t, h, "claude", h.claude); len(got) != 1 || got[0] != agent.ConfigPath {
				t.Fatalf("out %v", got)
			}
			before = treeOf(t, h.home)
			agent, _ = offAgent(h, refused)
			h.run(agent, claude, refused, "claude")
			h.wantNothing(before)
		}
	})

	t.Run("[TC-PDAGENT-497] an agent with hooks off leaves opencode's plugin when it calls another agent's file", func(t *testing.T) {
		for _, refused := range []bool{false, true} {
			h := setUp(t)
			plugin := filepath.Join(h.opencode, "plugins", "pdmux-activity.js")
			h.run(h.agent(), opencode, false, "opencode")
			if readText(t, plugin) != opencodePlugin(h.binary) {
				t.Fatal("the agent with hooks on did not install the plugin")
			}
			before := treeOf(t, h.home)
			for range 5 {
				agent, reason := offAgent(h, refused)
				h.wantReason(h.run(agent, opencode, refused, "opencode"), reason)
				there(t, plugin)
				h.run(h.agent(), opencode, false, "opencode")
			}
			h.wantNothing(before)
			if got := out(t, h, "opencode", h.opencode); len(got) > 0 {
				t.Fatalf("the ledger says %v took it out", got)
			}

			// The file it calls is no longer here: nobody's is left to keep, so it goes, once.
			if err := os.Rename(h.binary, h.binary+".away"); err != nil {
				t.Fatal(err)
			}
			agent, _ := offAgent(h, refused)
			h.run(agent, opencode, refused, "opencode")
			gone(t, plugin)
			if got := out(t, h, "opencode", h.opencode); len(got) != 1 || got[0] != agent.ConfigPath {
				t.Fatalf("out %v", got)
			}
		}
	})
}
