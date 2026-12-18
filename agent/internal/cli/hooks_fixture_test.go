package cli

import (
	"path/filepath"
	"testing"
)

// autoHost is one account in a folder of the test's own, with an agent on it. Nothing here
// looks at the real home, the real /etc or the real cache.
type autoHost struct {
	t    *testing.T
	home string
	// claude and opencode are the programs' folders, binary the agent's file.
	claude, opencode, binary string
	// managed is where an administrator's settings would be.
	managed string
}

const ownSettings = "{\n  \"theme\": \"dark\",\n  \"hooks\": {\n    \"Stop\": [ { \"hooks\": [ { \"type\": \"command\", \"command\": \"notify && beep\" } ] } ]\n  }\n}\n"

func newAutoHost(t *testing.T) *autoHost {
	t.Helper()
	home := t.TempDir()
	h := &autoHost{t: t, home: home, claude: filepath.Join(home, ".claude"), opencode: filepath.Join(home, ".config", "opencode"),
		binary: filepath.Join(home, "opt", "pdmux-agent"), managed: filepath.Join(home, "managed")}
	h.program(h.binary)
	writeFileAt(t, filepath.Join(h.claude, "settings.json"), ownSettings, 0o640)
	writeFileAt(t, filepath.Join(h.claude, "skills", "mine", "SKILL.md"), "mine\n", 0o644)
	writeFileAt(t, filepath.Join(h.opencode, "opencode.json"), "{}\n", 0o644)
	writeFileAt(t, filepath.Join(home, ".codex", "config.toml"), "model = \"x\"\n", 0o644)
	writeFileAt(t, h.config(), "{}\n", 0o600)
	return h
}

func (h *autoHost) config() string { return filepath.Join(h.home, ".config", "pdmux", "agent.json") }

// program is an agent file that writes down how it was called.
func (h *autoHost) program(path string) {
	writeFileAt(h.t, path, "#!/bin/sh\necho \"$0 $*\" >> '"+filepath.Join(h.home, "called")+"'\n", 0o755)
}

// agent is an agent of this account as it starts: nothing remembered but what is on disk.
func (h *autoHost) agent() *HookReporter {
	return &HookReporter{Executable: h.binary, Home: h.home, Getenv: func(string) string { return "" }, ConfigPath: h.config(),
		Version: "9.9.9", Managed: []string{h.managed}, HookDir: filepath.Join(h.home, ".cache", "hooks")}
}
