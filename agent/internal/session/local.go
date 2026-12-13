package session

import (
	"crypto/sha256"
	"fmt"
	"path/filepath"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

// EnvSessionRoot names an engine root explicitly, so two agents with different
// configurations (and so different upstream identities) serve one set of
// sessions: the desktop's embedded agent and its server link.
// SPIKE (spike/agent-link): an environment variable to prove the idea; the
// product change would more likely be a config field the desktop writes.
const EnvSessionRoot = "PDMUX_SESSION_ROOT"

func LocalClient(configPath, executable, version string) *Client {
	env := config.OSEnv()
	if explicit := env[EnvSessionRoot]; explicit != "" && filepath.IsAbs(explicit) && !state.IsRefusedDir(explicit) {
		return &Client{Root: filepath.Clean(explicit), Executable: executable, Version: version}
	}
	root := state.ResolveDir(state.DirInput{Env: env})
	identity := "default"
	if configPath != "" {
		absolute, _ := filepath.Abs(configPath)
		hash := sha256.Sum256([]byte(absolute))
		identity = fmt.Sprintf("%x", hash[:12])
	}
	return &Client{Root: filepath.Join(root, "sessions", identity), Executable: executable, Version: version}
}
