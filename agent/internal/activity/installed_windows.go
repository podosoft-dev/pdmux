//go:build windows

package activity

import "context"

// LoginShell is empty on Windows: a service there runs with the user's own
// PATH, and there is no login shell to ask.
func LoginShell(env []string) string { return "" }

// LoginShellPath is the agent's own PATH.
func LoginShellPath(_ context.Context, _ string, env []string) (string, bool) {
	path := envValue(env, "PATH")
	return path, path != ""
}
