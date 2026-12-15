package cli

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// hookProviders are the programs the agent reports hook state for, in the order
// `hooks status` prints them.
var hookProviders = []string{"claude", "codex", "opencode"}

// HookReporter reads, for each program this agent supports hooks for, whether
// the hooks pdmux relies on are installed, with the same code `hooks status`
// uses. It only reads: the agent never writes hooks by itself, and a person
// runs `pdmux-agent hooks install` on the host.
//
// Only the state, the event counts, a version string and, for a partial
// install, the names of the missing events (from the agent's own list) leave
// the host. The settings files are read here and never sent.
//
// ⚠ IT LOOKS AT THE ACCOUNT'S OWN SETTINGS, from the service's environment.
// `hooks status` run in a shell honours that shell's CLAUDE_CONFIG_DIR,
// CODEX_HOME and XDG_CONFIG_HOME; the service has none of them, so a person who
// keeps settings elsewhere is reported absent here until the service has the
// same variables.
type HookReporter struct {
	// Executable is the path of the running binary: the hook commands name it.
	Executable string
	// Home is the account's home directory.
	Home string
	// Getenv reads the service's environment; nil reads the real one.
	Getenv func(string) string
}

// NewHookReporter is a reporter for this process's account and binary.
func NewHookReporter() *HookReporter {
	executable, _ := os.Executable()
	home, _ := os.UserHomeDir()
	return &HookReporter{Executable: executable, Home: home}
}

func (r *HookReporter) getenv(name string) string {
	if r.Getenv != nil {
		return r.Getenv(name)
	}
	return os.Getenv(name)
}

func (r *HookReporter) files() []hookFile {
	files := make([]hookFile, 0, len(hookProviders))
	for _, provider := range hookProviders {
		files = append(files, hookFileFor(provider, "", r.Home, r.getenv))
	}
	return files
}

// Stamp changes when a settings file does: each file's modification time and
// size, or that it is absent. It stats three files and runs nothing.
func (r *HookReporter) Stamp() string {
	var out strings.Builder
	for _, file := range r.files() {
		info, err := os.Stat(file.path)
		if err != nil {
			fmt.Fprintf(&out, "%s:-;", file.provider)
			continue
		}
		fmt.Fprintf(&out, "%s:%d:%d;", file.provider, info.ModTime().UnixNano(), info.Size())
	}
	return out.String()
}

// Look reads every program's state now. The CLI versions come from programs,
// the agent's own hourly look at the installed CLIs, and nothing is run here:
// the report neither asks a login shell for a PATH nor runs `--version`, which
// is how a CLI a node version manager installs answered empty and an old install
// read as installed.
//
// ⚠ A PROGRAM WHOSE EVENTS DEPEND ON ITS VERSION IS NOT SAID TO BE INSTALLED
// WITHOUT ONE. Claude Code's newer events are expected only from a version on,
// so with no version in programs (no look yet, or the CLI did not answer) the
// count is unknown. A program with no hook of ours at all is still absent; that
// does not depend on the version.
func (r *HookReporter) Look(ctx context.Context, programs *protocol.AiPrograms) protocol.HookState {
	versions := map[string]string{}
	if programs != nil {
		for _, program := range programs.Programs {
			if program.Version != nil {
				versions[program.ID] = *program.Version
			}
		}
	}
	state := protocol.NewHookState()
	state.CheckedAt = time.Now().Unix()
	for _, file := range r.files() {
		if ctx.Err() != nil {
			break
		}
		version := versions[file.provider]
		file.events, _ = installableEvents(file.provider, version)
		reading := readHooks(file, r.Executable)
		if version == "" && len(gatedHookEvents[file.provider]) > 0 {
			if reading.state == HookInstalled || reading.state == HookPartial {
				reading.state = HookUnknown
			}
			reading.found, reading.expected, reading.missing = 0, 0, nil
		}
		program := protocol.NewHookProgram()
		program.ID = file.provider
		program.State = reading.state
		if reading.expected > 0 {
			found, expected := reading.found, reading.expected
			program.Found, program.Expected = &found, &expected
		}
		if reading.state == HookPartial && len(reading.missing) > 0 {
			missing := append([]string(nil), reading.missing...)
			program.Missing = &missing
		}
		if version != "" {
			program.Version = &version
		}
		state.Programs = append(state.Programs, program)
	}
	return state
}
