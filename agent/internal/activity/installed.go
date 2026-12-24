package activity

// Which AI CLIs are installed on this host, and which versions.
//
// ⚠ ON THE PATH A TERMINAL HAS, NOT THE ONE THIS PROCESS HAS. The agent runs under
// a service manager whose PATH is a handful of system directories, and the CLIs
// are installed per user: a native installer's `~/.local/bin`, a node version
// manager, a private prefix. Asking this process's PATH answers "none" on a host
// where a person types `claude` every day. A pdmux terminal starts `$SHELL -l` in
// a pseudo-terminal, so it is an interactive login shell, and that shell's PATH
// is the one a person means by "installed".
//
// ⚠ INTERACTIVE, NOT ONLY LOGIN. Measured on a dev host (2026-12-09): `bash -l`
// found claude and opencode but not codex, because the node version manager that
// puts codex on PATH is set up in `~/.bashrc` after its "not interactive, return"
// guard. `-l -i` found all three, as a terminal does.

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// Bounds on a look. Each child is bounded on its own, so a CLI that hangs costs
// its own entry and never the others.
const (
	// ShellTimeout bounds the login shell that reports PATH. A shell whose rc
	// files run something slow loses PATH, not the look: the agent's own PATH
	// and the usual per-user directories stand in (sys.ResolveBinary).
	ShellTimeout = 5 * time.Second
	// VersionTimeout bounds each `--version`.
	VersionTimeout = 5 * time.Second
	// ModelsTimeout bounds a model list, which may read a catalogue off the
	// network (`opencode models` took 1.0 s on a dev host, 2026-12-09).
	ModelsTimeout = 10 * time.Second
)

// pathMarker precedes PATH in the shell's output, so whatever an rc file prints
// on its way up is not read as PATH.
const pathMarker = "__PDMUX_PATH__"

// versionPattern is the first version-like word of `--version`: `2.1.340 (Claude
// Code)`, `codex-cli 0.175.0`, `1.19.6`.
var versionPattern = regexp.MustCompile(`\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.+-]+)?`)

// maxVersion is the contract's cap on a version string.
const maxVersion = 64

// InstallOptions configures FindInstalled. A zero value looks at the real host.
type InstallOptions struct {
	// Shell is the login shell; "" resolves it as a terminal would.
	Shell string
	// Env is what every child starts with; nil is the agent's environment minus
	// its own settings (sys.ChildEnv), so no child sees the host's token.
	Env []string
	// LoginPath replaces asking the shell; ok=false means it did not answer.
	LoginPath func(ctx context.Context, shell string, env []string) (path string, ok bool)
	// Run replaces sys.Run.
	Run func(ctx context.Context, file string, args []string, options sys.Options) sys.Result
	// Lookup replaces the fallback lookup used when the shell did not answer.
	Lookup func(name string) string
	// Pinned is the full path of a CLI that pdmux installed, by its name; "" for another. It
	// is what a workflow starts, so it is asked before whatever the PATH has.
	Pinned func(name string) string
	// StateDir is where a look keeps its files while it runs; "" is this agent's.
	StateDir string
	Now      func() time.Time
}

// FindInstalled looks for every profile's CLI and asks each one found for its
// version and, where the profile says how, its models. A profile with no
// Commands is not looked for.
func FindInstalled(ctx context.Context, profiles []Profile, options InstallOptions) protocol.AiPrograms {
	env := options.Env
	if env == nil {
		env = sys.ChildEnv()
	}
	env = withoutTerminal(env)
	run := options.Run
	if run == nil {
		run = sys.Run
	}
	now := options.Now
	if now == nil {
		now = time.Now
	}
	stateDir := options.StateDir
	if stateDir == "" {
		stateDir = state.ResolveDir(state.DirInput{Env: config.OSEnv()})
	}
	// Every look, the one at the agent's start too, whether or not opencode is still here.
	sweepOpenCodeLooks(stateDir, now())
	loginPath := options.LoginPath
	if loginPath == nil {
		loginPath = LoginShellPath
	}
	lookup := options.Lookup
	if lookup == nil {
		lookup = func(name string) string { return sys.ResolveBinary(name, sys.EnvValue(env, "HOME")) }
	}

	shell := options.Shell
	if shell == "" {
		shell = LoginShell(env)
	}
	path, ok := loginPath(ctx, shell, env)
	find := func(name string) string {
		if options.Pinned != nil {
			if pinned := options.Pinned(name); pinned != "" && sys.IsProgram(pinned) {
				return pinned
			}
		}
		if !ok {
			// The shell did not answer: look where a login shell usually would.
			if found := lookup(name); filepath.IsAbs(found) && sys.IsProgram(found) {
				return found
			}
			return ""
		}
		return sys.ProgramOnPath(name, path)
	}
	childEnv := env
	if ok {
		childEnv = sys.EnvWithPath(env, path)
	}

	out := protocol.NewAiPrograms()
	out.CheckedAt = now().Unix()
	for _, profile := range profiles {
		binary, command := "", ""
		for _, name := range profile.Commands {
			if binary = find(name); binary != "" {
				command = name
				break
			}
		}
		if binary == "" {
			continue
		}
		program := askProgram(ctx, run, binary, profile, childEnv, stateDir)
		// Only a pinned CLI is found where the shell does not: any other is on its PATH.
		if ok && offPath(command, path, sys.EnvValue(env, "HOME")) {
			off := true
			program.OffPath = &off
		}
		out.Programs = append(out.Programs, program)
	}
	return out
}

// offPath says whether a shell with this PATH misses name, and would find it with
// ~/.local/bin on it: only then is that folder the thing to tell a person to add.
func offPath(name, path, home string) bool {
	if home == "" || !sys.IsProgram(filepath.Join(home, ".local", "bin", name)) {
		return false
	}
	dirs := filepath.SplitList(path)
	for i, dir := range dirs {
		// bash searches a PATH entry that starts with ~ below the home folder.
		if rest, tilde := strings.CutPrefix(dir, "~/"); tilde {
			dirs[i] = filepath.Join(home, rest)
		}
	}
	return sys.ProgramOnPath(name, strings.Join(dirs, string(os.PathListSeparator))) == ""
}

// askProgram asks a CLI for its version and, where the profile says how, its models. opencode is
// asked with settings folders of its own (installed_opencode.go). What cannot be asked without a
// change to the person's is left out: a start takes any model then, and is offered none.
func askProgram(ctx context.Context, run func(context.Context, string, []string, sys.Options) sys.Result, binary string, profile Profile, env []string, stateDir string) protocol.AiProgram {
	program := protocol.NewAiProgram()
	program.ID = profile.ID
	settings := true
	var inherited []*os.File
	if profile.ID == "opencode" {
		lookEnv, held, done, read := openCodeEnv(env, stateDir)
		if lookEnv == nil {
			return program
		}
		defer done()
		env, settings, inherited = lookEnv, read, inheritedLock(held)
	}
	result := run(ctx, binary, []string{"--version"}, sys.Options{TimeoutMs: int(VersionTimeout / time.Millisecond), Env: env, MaxOutput: 4096, ExtraFiles: inherited})
	if version := ParseVersion(result); version != "" {
		program.Version = &version
	}
	if len(profile.ListModels) > 0 && settings {
		listed := run(ctx, binary, profile.ListModels, sys.Options{TimeoutMs: int(ModelsTimeout / time.Millisecond), Env: env, MaxOutput: 64 * 1024, ExtraFiles: inherited})
		if listed.Code == 0 && !listed.TimedOut {
			models := parseModels(listed.Stdout)
			program.Models = &models
		}
	}
	return program
}

// ParseVersion is the version a `--version` printed, or "" when it printed none
// or did not finish.
func ParseVersion(result sys.Result) string {
	if result.TimedOut || result.NotFound {
		return ""
	}
	text := result.Stdout
	if strings.TrimSpace(text) == "" {
		text = result.Stderr
	}
	version := versionPattern.FindString(text)
	if len(version) > maxVersion {
		return ""
	}
	return version
}

// parseModels keeps the lines that are model names — the form a launch accepts
// (LaunchValue), so a header or a warning line is not offered as a model —
// without repeats, up to the contract's cap.
func parseModels(text string) []string {
	models := []string{}
	seen := map[string]bool{}
	for line := range strings.SplitSeq(text, "\n") {
		model := strings.TrimSpace(line)
		if !LaunchValue.MatchString(model) || seen[model] {
			continue
		}
		seen[model] = true
		models = append(models, model)
		if len(models) == protocol.AiProgramModelsMax {
			break
		}
	}
	return models
}

// parseLoginPath is PATH from the shell's output: the line after the marker.
func parseLoginPath(output string) (string, bool) {
	_, after, found := strings.Cut(output, pathMarker+"\n")
	if !found {
		return "", false
	}
	path, _, _ := strings.Cut(after, "\n")
	path = strings.TrimSpace(path)
	return path, path != ""
}

// withoutTerminal drops what would tie a child to a terminal it does not have:
// a multiplexer's variables (a tmux client started from here would join that
// server) and the terminal type, which is set to one that asks for no colour or
// cursor control.
func withoutTerminal(env []string) []string {
	out := make([]string, 0, len(env)+2)
	for _, entry := range env {
		name, _, _ := strings.Cut(entry, "=")
		switch name {
		case "TMUX", "TMUX_PANE", "TERM", "NO_COLOR":
			continue
		}
		out = append(out, entry)
	}
	return append(out, "TERM=dumb", "NO_COLOR=1")
}

// ServiceLoginPath is PATH as the login shell of the account this service runs
// as sets it up, read the way FindInstalled reads it. ok is false when the shell
// did not answer or answered nothing.
func ServiceLoginPath(ctx context.Context) (string, bool) {
	env := withoutTerminal(sys.ChildEnv())
	path, ok := LoginShellPath(ctx, LoginShell(env), env)
	return path, ok && path != ""
}
