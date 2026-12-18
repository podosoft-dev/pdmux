package cli

import (
	"context"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// hookProviders are the programs the agent reports hook state for, in the order
// `hooks status` prints them.
var hookProviders = []string{"claude", "codex", "opencode"}

// HookReporter is the agent's hand on the AI CLIs' hooks: Install puts in what may be put
// in without asking (hooks_auto.go), and Look reads what is there, with the same code
// `hooks status` uses.
//
// Only the state, the event counts, a version string, the names of missing events (from
// the agent's own list), who put the hooks there and when, a reason code, when a hook last
// ran and this binary's path leave the host. The settings files are read here and never
// sent.
//
// ⚠ THE REPORT IS ABOUT THE ACCOUNT'S OWN SETTINGS, from the service's environment.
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
	// Off is the config file's `"hooks": false`: this host installs none by itself.
	Off bool
	// ConfigPath names this agent among the account's agents, and Version its build.
	ConfigPath, Version string
	// Account is the name of the account this process runs as, which the card shows
	// beside the command: the hooks are in that account's home. "" when not known.
	Account string
	// Managed are the folders an administrator's Claude Code settings are in; nil is this
	// platform's own.
	Managed []string
	// HookDir is where the hooks record what they saw; "" is the real one.
	HookDir string
	// Logger says what was installed or removed, without a path.
	Logger *log.Logger
	// beforeSwap is a test's: it runs before each step another process could see.
	beforeSwap func(string)

	mu sync.Mutex
	// reasons is why Install did not write, per program; nil until it ran.
	reasons map[string]string
	started bool
}

// NewHookReporter is a reporter for this process's account and binary.
func NewHookReporter() *HookReporter {
	executable, _ := os.Executable()
	home, _ := os.UserHomeDir()
	return &HookReporter{Executable: executable, Home: home, Version: AgentVersion, Account: accountName(user.Current, os.Getenv)}
}

// accountName is the name of the account this process runs as: the system's
// answer, else what the service manager put in USER or LOGNAME (a static Linux
// build reads only /etc/passwd, so a directory account is not found there).
func accountName(current func() (*user.User, error), getenv func(string) string) string {
	if found, err := current(); err == nil && found.Username != "" {
		return found.Username
	}
	for _, name := range []string{"USER", "LOGNAME"} {
		if value := getenv(name); value != "" {
			return value
		}
	}
	return ""
}

func (r *HookReporter) getenv(name string) string {
	if r.Getenv != nil {
		return r.Getenv(name)
	}
	return os.Getenv(name)
}

func (r *HookReporter) hookStore() *activity.HookStore {
	if r.HookDir != "" {
		return &activity.HookStore{Dir: r.HookDir}
	}
	return &activity.HookStore{Dir: activity.DefaultHookDir()}
}

func (r *HookReporter) files() []hookFile {
	files := make([]hookFile, 0, len(hookProviders))
	for _, provider := range hookProviders {
		files = append(files, hookFileFor(provider, "", r.Home, r.getenv))
	}
	return files
}

// Stamp changes when something the state depends on does: a settings file, the agent's own
// folder or plugin, the folder they are in, the account's ledger, an administrator's
// settings, and the first run of a program's hook. It stats a few files and runs nothing.
func (r *HookReporter) Stamp() string {
	var out strings.Builder
	stamp := func(name, path string) {
		info, err := os.Lstat(path)
		if err == nil && info.Mode()&os.ModeSymlink != 0 {
			info, err = os.Stat(path)
		}
		if err != nil {
			fmt.Fprintf(&out, "%s:-;", name)
			return
		}
		fmt.Fprintf(&out, "%s:%d:%d;", name, info.ModTime().UnixNano(), info.Size())
	}
	for _, file := range r.files() {
		stamp(file.provider, file.path)
	}
	for _, provider := range []string{"claude", "opencode"} {
		for i, root := range r.roots(provider) {
			name := fmt.Sprintf("%s%d", provider, i)
			stamp(name+"root", root)
			stamp(name+"parent", hookParent(provider, root))
			stamp(name, hookTarget(provider, root))
			if provider == "claude" {
				stamp(name+"settings", filepath.Join(root, "settings.json"))
				stamp(name+"marker", filepath.Join(hookTarget(provider, root), folderMarkerName))
				stamp(name+"hooks", filepath.Join(hookTarget(provider, root), filepath.FromSlash(folderHooks)))
			}
		}
	}
	stamp("ledger", hookLedgerPath(r.Home))
	for i, folder := range r.managed() {
		stamp(fmt.Sprintf("managed%d", i), filepath.Join(folder, "managed-settings.json"))
		stamp(fmt.Sprintf("managed%dd", i), filepath.Join(folder, "managed-settings.d"))
	}
	for _, provider := range hookProviders {
		fmt.Fprintf(&out, "%s:seen%v;", provider, r.hookStore().SeenAt(provider) > 0)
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
	versions := programVersions(programs)
	state := protocol.NewHookState()
	state.CheckedAt = time.Now().Unix()
	if protocol.HookBinOK(r.Executable) {
		state.Bin = &r.Executable
	}
	if protocol.HookUserOK(r.Account) {
		state.User = &r.Account
	}
	ledger, err := readLedger(r.Home)
	if err != nil {
		ledger = &hookLedger{}
	}
	r.mu.Lock()
	reasons := r.reasons
	r.mu.Unlock()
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
		place := ledgerPlace{}
		if known := ledger.Places[placeKey(file.provider, file.root)]; known != nil {
			place = *known
		}
		if by := putBy(file.provider, reading, place); by != "" {
			program.By = &by
			if by != "person" && place.WrittenAt > 0 {
				at := place.WrittenAt
				program.At = &at
			}
		}
		if seen := r.hookStore().SeenAt(file.provider); seen > 0 {
			program.SeenAt = &seen
		}
		reason := reasons[file.provider]
		if reasons == nil && file.provider != "codex" && autoHooks && r.Executable != "" && r.Home != "" {
			reason = reasonPending // before the first Install
		}
		if reason == reasonPending && reading.state == HookInstalled {
			reason = "" // nothing is left to do
		}
		if reason == reasonNeedsTrust && reading.state == HookInstalled && program.SeenAt != nil {
			reason = "" // a hook ran, so a person trusted it
		}
		if reason != "" {
			program.Reason = &reason
		}
		state.Programs = append(state.Programs, program)
	}
	return state
}

// putBy is who put the hooks that were found there: "agent", "person", "both" or "".
func putBy(provider string, reading hookReading, place ledgerPlace) string {
	own, agents := reading.bySettings, reading.byFolder
	if provider == "opencode" {
		agents = reading.state == HookInstalled
	}
	if place.By == "person" {
		own, agents = own || agents, false
	}
	switch {
	case own && agents:
		return "both"
	case own:
		return "person"
	case agents:
		return "agent"
	}
	return ""
}
