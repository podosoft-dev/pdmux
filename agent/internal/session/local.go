package session

import (
	"crypto/sha256"
	"fmt"
	"path/filepath"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

// RootFor is the engine root an agent with this config uses.
//
// explicit is the config file's `sessionRoot` (already checked to be absolute):
// it lets a second agent with its own config, and so its own server identity,
// serve the same engines as the first. The desktop's server link names the
// embedded agent's root this way, so both see the same sessions. Without it the
// root is per config file, so two unrelated agents on one account never share
// sessions by accident.
//
// ⚠ PRINT THIS, DO NOT RE-IMPLEMENT IT. `pdmux-agent session root --config <file>`
// answers it for another program; a second copy of the hash would drift.
func RootFor(configPath, explicit string) string {
	if explicit != "" {
		return filepath.Clean(explicit)
	}
	root := state.ResolveDir(state.DirInput{Env: config.OSEnv()})
	identity := "default"
	if configPath != "" {
		absolute, _ := filepath.Abs(configPath)
		hash := sha256.Sum256([]byte(absolute))
		identity = fmt.Sprintf("%x", hash[:12])
	}
	return filepath.Join(root, "sessions", identity)
}

// LocalClient talks to the engines under RootFor(configPath, sessionRoot).
func LocalClient(configPath, sessionRoot, executable, version string) *Client {
	return &Client{Root: RootFor(configPath, sessionRoot), Executable: executable, Version: version}
}
