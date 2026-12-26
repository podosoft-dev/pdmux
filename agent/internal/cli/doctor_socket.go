package cli

import (
	"fmt"
	"path/filepath"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
)

// socketPathMax is the longest path a unix socket takes: sun_path less its ending NUL.
func socketPathMax(goos string) int {
	if goos == "linux" {
		return 107
	}
	return 103 // macOS and the BSDs
}

// doctorSocket warns of an agent.sock whose path is too long to listen or connect on: each
// installed agent's, or the environment's when it names a folder or none is installed.
func doctorSocket(deps Deps) (Check, bool) {
	goos := linkGOOS(deps)
	if goos == "windows" {
		return Check{}, false
	}
	var paths []string
	if deps.Env[state.EnvStateDir] == "" {
		for _, row := range localInstances(deps) {
			paths = append(paths, filepath.Join(row.StateDir, local.SocketName))
		}
	}
	if len(paths) == 0 {
		paths = []string{localSocketPath(deps.Env)}
	}
	limit := socketPathMax(goos)
	for _, path := range paths {
		if len(path) > limit {
			return Check{Name: "local socket", OK: true, Warn: true, Detail: fmt.Sprintf(
				"%s is %d bytes, over the %d a socket path can have here, so `note`, `claim`, `lease` and the hooks cannot reach that agent; give it a shorter %s and restart it",
				path, len(path), limit, state.EnvStateDir)}, true
		}
	}
	return Check{}, false
}
