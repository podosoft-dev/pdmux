package term

import (
	"os"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// Inherited terminal state a native session's shell must not carry over from
// whichever process started its engine. It is the list the desktop app removes
// before it starts its embedded agent (apps/desktop/src/local-agent.ts,
// inheritedTerminalState), kept here so an engine started by any other agent (the
// server link under systemd or launchd, a host agent, a person's CLI) produces
// the same shell. TERM, COLORTERM and TERM_PROGRAM are then set below.
var inheritedTerminalState = []string{
	"TMUX", "NO_COLOR", "FORCE_COLOR", "CLICOLOR", "CLICOLOR_FORCE",
	"TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION",
	"CODEX_CI", "CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID", "CODEX_PERMISSION_PROFILE",
	"CODEX_MANAGED_BY_NPM", "CODEX_MANAGED_PACKAGE_ROOT", "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS", "CODEX_VERSION",
	"CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT",
}

// What every pdmux renderer is: xterm.js in a page or in the desktop app.
const (
	sessionTerm        = "xterm-256color"
	sessionColorTerm   = "truecolor"
	sessionTermProgram = "PDMux"
)

// SessionEnv is the environment of a native session's shell, computed from the
// environment of the engine that starts it.
//
// ⚠ IT MUST NOT DEPEND ON WHICH AGENT STARTED THE ENGINE. Two agents can share one
// engine root (the desktop's embedded agent and its server link), and the engine
// is started by whichever needs it first: the app with its own environment, or a
// systemd or launchd service with a minimal one. Without this the same session
// had colour from one and not the other, and the agent's own settings in
// whichever started it. What a service manager cannot know (PATH, the locale,
// the login shell) the link carries in its service definition
// (cli.LinkServiceEnv); what pdmux decides is set here.
//
// lookupShell answers the login shell when SHELL is absent; nil skips it.
func SessionEnv(environ []string, lookupShell func() string) []string {
	base := sys.WithoutAgentEnv(environ)
	out := make([]string, 0, len(base)+4)
	home, shell := false, false
	for _, entry := range base {
		name, value, _ := strings.Cut(entry, "=")
		if isInheritedTerminalState(name) {
			continue
		}
		if name == "HOME" && value != "" {
			home = true
		}
		if name == "SHELL" && value != "" {
			shell = true
		}
		out = append(out, entry)
	}
	if !home {
		if dir, err := os.UserHomeDir(); err == nil && dir != "" {
			out = append(out, "HOME="+dir)
		}
	}
	if !shell && lookupShell != nil {
		if login := lookupShell(); login != "" {
			out = append(out, "SHELL="+login)
		}
	}
	out = platformTerminalEnv(out)
	return append(withoutName(out, "TERM"), "TERM="+sessionTerm, "COLORTERM="+sessionColorTerm, "TERM_PROGRAM="+sessionTermProgram)
}

func isInheritedTerminalState(name string) bool {
	for _, candidate := range inheritedTerminalState {
		if name == candidate {
			return true
		}
	}
	return false
}

func withoutName(environ []string, name string) []string {
	out := environ[:0:0]
	for _, entry := range environ {
		if !strings.HasPrefix(entry, name+"=") {
			out = append(out, entry)
		}
	}
	return out
}
