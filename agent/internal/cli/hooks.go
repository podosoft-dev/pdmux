package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/semver"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// hookEvents are the events each CLI reports through `pdmux-agent hook`.
// Only names the installed CLIs were checked to know (2026-12-09: Claude Code
// 2.1.340, Codex 0.175): a settings file with an event its CLI does not know
// may be refused as a whole, taking the person's other settings with it.
//
// Claude Code's `Interrupt`, `StopFailure` and `PostToolUseFailure` are in
// gatedHookEvents, not here: they go in only for a CLI new enough to know them.
var hookEvents = map[string][]string{
	"claude": {"SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Notification", "Stop", "SessionEnd"},
	"codex":  {"SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "Interrupt", "SessionEnd"},
}

// gatedHookEvents are events a CLI knows only from some version on. install
// asks the CLI on PATH for its version and adds an event only when it is that
// version or later; otherwise it leaves the event out, taking out an entry an
// earlier install made for it.
//
// ⚠ AN EVENT NAME THE CLI DOES NOT KNOW STOPS IT AT EVERY START. Measured with
// Claude Code 2.1.345 (2026-12-13): it shows a blocking "Settings Warning"
// dialog. The versions are the CLI's own changelog, read from 2.1.346 on
// 2026-12-14: `StopFailure` arrived in 2.1.78, `Interrupt` in 2.1.335. 2.1.346
// started with both and no warning, and sent `Interrupt` for Escape (`reason:
// stop`) and for a declined permission (`permission_denied`), with no Stop.
//
// Without them a turn that ends in an API error or an interruption sends no
// end event, and the hook keeps saying busy (activity.judgeAI).
//
// `PostToolUseFailure` is how a tool call that failed ends: measured with
// 2.1.346, a shell command that exits non-zero sends it and no PostToolUse.
// Without it a session check reads a failed call as one whose outcome is
// unknown (internal/check). The changelog first names it in 2.1.119 (its
// `duration_ms`); its arrival is not listed, so 2.1.119 is the earliest
// version known to have it.
var gatedHookEvents = map[string][]gatedHookEvent{
	"claude": {{Name: "StopFailure", Since: "2.1.78"}, {Name: "PostToolUseFailure", Since: "2.1.119"}, {Name: "Interrupt", Since: "2.1.335"}},
}

type gatedHookEvent struct{ Name, Since string }

// hookCommands are the executables whose version decides the gated events.
var hookCommands = map[string]string{"claude": "claude", "codex": "codex"}

// installableEvents are the events install writes for provider with the CLI
// at version, and the gated ones it leaves out.
func installableEvents(provider, version string) (events []string, left []gatedHookEvent) {
	events = append(events, hookEvents[provider]...)
	for _, gated := range gatedHookEvents[provider] {
		if order, ok := semver.CompareStrings(version, gated.Since); ok && order >= 0 {
			events = append(events, gated.Name)
		} else {
			left = append(left, gated)
		}
	}
	return events, left
}

// cliVersion asks the CLI a provider's hooks are for for its version, on the
// PATH this command was given. "" when there are no gated events to decide,
// no CLI on PATH, or no version in what it printed.
func cliVersion(provider string, deps Deps, getenv func(string) string) string {
	if len(gatedHookEvents[provider]) == 0 {
		return ""
	}
	if deps.CLIVersion != nil {
		return deps.CLIVersion(provider)
	}
	path := sys.ProgramOnPath(hookCommands[provider], getenv("PATH"))
	if path == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), activity.VersionTimeout)
	defer cancel()
	return activity.ParseVersion(sys.Run(ctx, path, []string{"--version"}, sys.Options{
		TimeoutMs: int(activity.VersionTimeout / time.Millisecond), Env: sys.ChildEnv(),
	}))
}

// hookGroup and hookEntry are the shape Claude Code and Codex both read, in the
// key order their documentation writes it.
type hookGroup struct {
	Hooks []hookEntry `json:"hooks"`
}

type hookEntry struct {
	Type    string `json:"type"`
	Command string `json:"command"`
	Timeout int    `json:"timeout"`
	// Async and AsyncRewake are the waiter's alone (hookWaitEvent).
	Async       bool `json:"async,omitempty"`
	AsyncRewake bool `json:"asyncRewake,omitempty"`
}

// hookWaitEvent stands, in the lists of what the agent's own folder answers, for the process
// that waits for a note beside the session (hook_wait.go). It is no event of Claude Code's and
// is never written as one: it goes in as a second hook of each of hookWaitEvents.
//
// ⚠ A CLAUDE CODE THAT DOES NOT KNOW `asyncRewake` WOULD RUN THE WAITER IN THE FOREGROUND, so
// it goes in by version only, and `async` stands beside it. The changelog first names the field
// in 2.1.287 and does not list its arrival; 2.1.333 is the first that ends a waiter that keeps
// waking a session at once, so that is the version asked for.
const (
	hookWaitEvent = "(waits for notes)"
	hookWaitSince = "2.1.333"
	// hookWaitSeconds is how long Claude Code lets a waiter run: a session can be idle for
	// days, and a waiter that ran out would be started again only by its next event. In
	// milliseconds it has to stay below 2^31, where a JavaScript timer ends at once.
	hookWaitSeconds = 14 * 24 * 60 * 60
)

// hookWaitEvents start a waiter, those of them the CLI knows; the one that already waits
// stays the only one. A turn that failed or was interrupted ends with no Stop.
var hookWaitEvents = []string{"SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "Interrupt"}

// folderEvents are what the agent's own folder answers with Claude Code at version.
func folderEvents(version string) []string {
	events, _ := installableEvents("claude", version)
	if order, ok := semver.CompareStrings(version, hookWaitSince); ok && order >= 0 {
		events = append(events, hookWaitEvent)
	}
	if order, ok := semver.CompareStrings(version, hookInletSince); ok && order >= 0 {
		events = append(events, hookInletEvent)
	}
	return events
}

// hookTimeoutSeconds bounds one hook run; recording a state takes milliseconds.
// Three, because Codex clamps its Interrupt and SessionEnd hooks to three and
// warns at every start when asked for more.
const hookTimeoutSeconds = 3

// opencodePluginMarker starts the plugin file. Uninstall removes a file only
// when it starts with this line, so a person's own plugin of the same name is
// never deleted.
const opencodePluginMarker = "// pdmux-activity: written by `pdmux-agent hooks install`; remove with `pdmux-agent hooks uninstall`."

const hooksHelp = `Usage: pdmux-agent hooks install|status|uninstall [--provider claude|codex|opencode]
                         [--project <dir>] [--no-statusline] [--dry-run]

Reports an AI CLI's state to this agent from the CLI's own hooks, which is more
accurate than reading its screen. A running agent installs them by itself for
Claude Code (a folder of its own, ~/.claude/skills/pdmux-agent; your settings are
not changed) and opencode. uninstall takes them out and keeps the agent from
putting them back; install does it by hand and switches that on again.
With them, what you write in pdmux's chat reaches Claude Code and opencode as
your own prompt, without keys pressed in the terminal.

For a Claude Code older than 2.1.157 and for Codex, install merges only entries
it owns into the CLI's settings; uninstall removes exactly those.
Before the first change
it keeps the file as it was beside it, named like it with .pdmux-backup added.
A read-only file, and a link that leaves the CLI's folder, are left as they are.
--project writes the project's settings instead of your own. Codex runs a new
hook only after you review and trust it with /hooks.

For Claude Code, install also wraps your own status line: Claude reports its
plan limits only to the status line, and the wrapper records them, then runs
the status line you had and prints only its output. Your status line is kept in
pdmux-statusline.json beside settings.json, and uninstall puts it back.
--no-statusline installs the hooks only and leaves the status line as it is
(no plan limits are recorded then). --dry-run shows both changes without
making them.
`

// hookFile is where one CLI's hooks live.
type hookFile struct {
	provider string
	// root is the CLI's configuration folder: the file, links followed, stays in it.
	root string
	path string
	// folder is the agent's own folder beside Claude Code's settings (hooks_folder.go),
	// "" where there is none.
	folder string
	// events are the events install writes and status expects.
	events []string
}

// settings is the file as settingsEditor takes it. opencode's is a plugin this agent
// wrote, so there is nothing of the person's to keep a copy of.
func (f hookFile) settings() settingsFile {
	return settingsFile{root: f.root, path: f.path, backup: f.provider != "opencode"}
}

func commandHooks(argv []string, deps Deps) int {
	if len(argv) == 0 {
		fmt.Fprint(deps.Stderr, hooksHelp)
		return exitRefused
	}
	action := argv[0]
	providers := []string{"claude", "codex", "opencode"}
	project, dryRun, noStatusline, all := "", false, false, true
	why := ""
	for i := 1; i < len(argv); i++ {
		switch argv[i] {
		case "--dry-run":
			dryRun = true
		case "--no-statusline":
			noStatusline = true
		case "--with-agent":
			// `pdmux-agent uninstall` takes the hooks out before the agent itself.
			why = ledgerUninstalled
		case "--provider", "--project":
			flag := argv[i]
			i++
			if i >= len(argv) {
				fmt.Fprint(deps.Stderr, hooksHelp)
				return exitRefused
			}
			if flag == "--project" {
				project = argv[i]
				continue
			}
			if _, ok := hookEvents[argv[i]]; !ok && argv[i] != "opencode" {
				fmt.Fprintf(deps.Stderr, "Unknown provider %q\n\n%s", argv[i], hooksHelp)
				return exitRefused
			}
			providers, all = []string{argv[i]}, false
		default:
			fmt.Fprint(deps.Stderr, hooksHelp)
			return exitRefused
		}
	}
	if action != "install" && action != "status" && action != "uninstall" {
		fmt.Fprint(deps.Stderr, hooksHelp)
		return exitRefused
	}
	if deps.Executable == "" {
		fmt.Fprintln(deps.Stderr, "Cannot tell where this binary is, so no hook can name it.")
		return exitFailed
	}
	getenv := os.Getenv
	if deps.Env != nil {
		getenv = func(name string) string { return deps.Env[name] }
	}
	failed := false
	editor := &settingsEditor{beforeSwap: deps.BeforeSettingsSwap}
	hand := newHandHooks(deps, getenv, dryRun)
	if project != "" {
		hand = nil // the agent looks after the account's hooks, never a project's
	}
	for _, provider := range providers {
		file := hookFileFor(provider, project, deps.Home, getenv)
		version := cliVersion(provider, deps, getenv)
		var left []gatedHookEvent
		file.events, left = installableEvents(provider, version)
		// The status line is the account's, not a project's: only your own settings carry it.
		wrapStatusline := provider == "claude" && project == ""
		var err error
		if hand != nil {
			// First: what a running agent does next depends on it.
			switch action {
			case "install":
				err = hand.switchOn(provider, all)
			case "uninstall":
				err = hand.switchOff(provider, all, why)
			}
			if err != nil {
				fmt.Fprintf(deps.Stderr, "%s: %s: %v\n", provider, hookLedgerPath(deps.Home), err)
				failed = true
				continue
			}
		}
		switch action {
		case "status":
			text, path := hookStatus(file, deps.Executable)
			fmt.Fprintf(deps.Stdout, "%-9s %s  %s\n", provider, text, path)
			if readHooks(file, deps.Executable).waits {
				fmt.Fprintf(deps.Stdout, "%-9s waits for notes beside each session  %s\n", provider, file.folder)
			}
			if readHooks(file, deps.Executable).takes {
				fmt.Fprintf(deps.Stdout, "%-9s takes what you write in pdmux's chat  %s\n", provider, file.folder)
			}
			if wrapStatusline {
				fmt.Fprintf(deps.Stdout, "%-9s statusline %s  %s\n", provider, statuslineStatus(file.path, deps.Executable), file.path)
			}
			if ledger, err := readLedger(deps.Home); hand != nil && err == nil && ledger.off(provider) && provider != "codex" {
				fmt.Fprintf(deps.Stdout, "%-9s the agent does not install them by itself: switched off (`hooks install` switches it on)  %s\n", provider, hookLedgerPath(deps.Home))
			}
			continue
		case "install":
			err = hand.install(editor, file, version)
			if hand == nil {
				err = applyHooks(editor, file, deps.Executable, true, dryRun, deps.Stdout)
			}
			if err == nil && len(left) > 0 {
				fmt.Fprintf(deps.Stdout, "%-9s %s\n", provider, leftOut(provider, version, left))
			}
			switch {
			case err != nil || !wrapStatusline:
			case noStatusline:
				// Uninstall still restores a wrapper an earlier install made.
				verb := "left"
				if dryRun {
					verb = "would be left"
				}
				fmt.Fprintf(deps.Stdout, "%-9s statusline %s as it is (--no-statusline)  %s\n", provider, verb, file.path)
			default:
				err = applyStatusline(editor, file, deps.Executable, true, dryRun, deps.Stdout)
			}
		case "uninstall":
			if wrapStatusline {
				err = applyStatusline(editor, file, deps.Executable, false, dryRun, deps.Stdout)
			}
			if err == nil && hand == nil {
				err = applyHooks(editor, file, deps.Executable, false, dryRun, deps.Stdout)
			} else if err == nil {
				err = hand.uninstall(editor, file, why != "")
			}
		}
		if err != nil {
			fmt.Fprintf(deps.Stderr, "%s: %s: %v\n", provider, file.path, err)
			failed = true
		}
	}
	if failed {
		return exitFailed
	}
	return exitOK
}

// leftOut says which gated events install left out, and why.
func leftOut(provider, version string, left []gatedHookEvent) string {
	names := make([]string, 0, len(left))
	for _, gated := range left {
		names = append(names, gated.Name+" (from "+gated.Since+")")
	}
	found := "no " + hookCommands[provider] + " on PATH answered --version"
	if version != "" {
		found = "found " + version
	}
	return "left out " + strings.Join(names, ", ") + ": " + found + "; run install again after updating the CLI"
}

func hookFileFor(provider, project, home string, getenv func(string) string) hookFile {
	file := hookFile{provider: provider}
	// folder is the CLI's own folder: inside the project, where its variable says, or
	// in the home directory.
	folder := func(inProject, variable string, inHome ...string) string {
		if project != "" {
			return filepath.Join(project, inProject)
		}
		if dir := getenv(variable); dir != "" {
			return dir
		}
		return filepath.Join(append([]string{home}, inHome...)...)
	}
	switch provider {
	case "claude":
		file.root = folder(".claude", "CLAUDE_CONFIG_DIR", ".claude")
		name := "settings.json"
		if project != "" {
			name = "settings.local.json"
		} else {
			file.folder = hookTarget("claude", file.root)
		}
		file.path = filepath.Join(file.root, name)
	case "codex":
		file.root = folder(".codex", "CODEX_HOME", ".codex")
		file.path = filepath.Join(file.root, "hooks.json")
	case "opencode":
		if file.root = folder(".opencode", "XDG_CONFIG_HOME", ".config"); project == "" {
			file.root = filepath.Join(file.root, "opencode")
		}
		file.path = filepath.Join(file.root, "plugins", "pdmux-activity.js")
	}
	return file
}

// hookCommand is the command line a CLI runs, quoted for the shell it uses.
func hookCommand(executable, provider string) string {
	return "'" + strings.ReplaceAll(executable, "'", `'\''`) + "' hook " + provider
}

// ours is whether a hook command was written by install, from any binary path.
func ours(command, provider string) bool {
	return strings.Contains(command, "pdmux-agent") && strings.HasSuffix(command, " hook "+provider)
}

// Hook states, as `hooks status` and the agent's report both say them.
const (
	HookInstalled = "installed"
	HookPartial   = "partial"
	HookAbsent    = "absent"
	HookUnknown   = "unknown"
)

// hookReading is what one settings file says about this agent's hooks. text is
// the line `hooks status` prints; the rest is what the report sends.
type hookReading struct {
	state string
	// found and expected count events; expected is 0 where there is nothing to
	// count (opencode installs one plugin file, an unreadable file has no answer).
	found, expected int
	// missing are the events of file.events the settings file lacks, set for
	// partial: names from the agent's own list, never text from the file.
	missing []string
	text    string
	// bySettings and byFolder are where Claude Code's were found.
	bySettings, byFolder bool
	// waits is whether the folder starts a waiter for notes.
	waits bool
	// takes is whether the folder's mod gives a session its person's words from pdmux's chat.
	takes bool
}

// maxSettingsBytes caps what is read of one settings file. A real one is a few
// kilobytes; a larger file is not one, and the agent reads it in a loop that
// lives as long as the service.
const maxSettingsBytes = 1 << 20

var (
	errNotRegular = errors.New("not a regular file")
	errTooLarge   = errors.New("larger than 1 MiB")
)

// readSettings reads a settings file that is safe to read in a long-lived loop.
//
// ⚠ IT OPENS WITHOUT BLOCKING AND CHECKS THE OPEN HANDLE. Opening a FIFO for
// reading blocks until a writer comes, and reading a device may never end; a
// path checked with Stat and then opened can be swapped in between. So: open
// with O_NONBLOCK, ask the handle what it is, and read only a regular file, at
// most maxSettingsBytes. A symlink is followed, as `hooks status` always did,
// and what it points at must be a regular file by the same test; one that
// points nowhere reads as absent.
func readSettings(path string) ([]byte, error) {
	data, _, err := readOpened(path, 0)
	return data, err
}

// readOpened is readSettings opening with flags added, and what the open handle
// says the file is.
func readOpened(path string, flags int) ([]byte, fs.FileInfo, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|flags, 0)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil, errNotRegular
	}
	if info.Size() > maxSettingsBytes {
		return nil, nil, errTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(f, maxSettingsBytes+1))
	if err != nil {
		return nil, nil, err
	}
	if len(data) > maxSettingsBytes {
		return nil, nil, errTooLarge
	}
	return data, info, nil
}

// readHooks reads one CLI's settings file and says how many of the events install
// would write for it are there. It is the one reader: `hooks status` prints its
// text, the agent's report sends its state, so the two cannot disagree.
func readHooks(file hookFile, executable string) hookReading {
	data, err := readSettings(file.path)
	if errors.Is(err, os.ErrNotExist) && file.folder == "" {
		return hookReading{state: HookAbsent, expected: len(file.events), text: "not installed"}
	}
	if errors.Is(err, os.ErrNotExist) {
		data, err = []byte("{}"), nil
	}
	if err != nil {
		return hookReading{state: HookUnknown, text: "unreadable (" + err.Error() + ")"}
	}
	if file.provider == "opencode" {
		switch {
		case !bytes.HasPrefix(data, []byte(opencodePluginMarker)):
			return hookReading{state: HookAbsent, text: "not installed (a file of that name is not ours)"}
		case !bytes.Contains(data, []byte(jsString(executable))) && !slices.ContainsFunc(opencodeBinaries(string(data)), isProgram):
			return hookReading{state: HookAbsent, text: "installed for another binary"}
		}
		return hookReading{state: HookInstalled, text: "installed"}
	}
	settings, err := parseObject(data)
	if err != nil {
		return hookReading{state: HookUnknown, text: "unreadable (" + err.Error() + ")"}
	}
	found := 0
	var missing, folder []string
	var plugins map[string]any
	_ = json.Unmarshal(settings.get("enabledPlugins"), &plugins)
	if file.folder != "" && plugins[hookPluginKey] != false {
		if events, binaries := readFolderHooks(file.folder); slices.Contains(binaries, executable) || slices.ContainsFunc(binaries, isProgram) {
			folder = events
		}
	}
	reading := hookReading{expected: len(file.events)}
	hooks, _ := parseObject(settings.get("hooks"))
	if string(bytes.TrimSpace(settings.get("disableAllHooks"))) == "true" {
		hooks, folder = nil, nil
	}
	for _, event := range file.events {
		var groups []struct {
			Hooks []struct {
				Command string `json:"command"`
			} `json:"hooks"`
		}
		_ = json.Unmarshal(hooks.get(event), &groups)
		had := found
		if slices.Contains(folder, event) {
			found++
			reading.byFolder = true
		}
	scan:
		for _, group := range groups {
			for _, hook := range group.Hooks {
				// Another pdmux-agent of this host serves as well as this one.
				if hook.Command == hookCommand(executable, file.provider) || ours(hook.Command, file.provider) && slices.ContainsFunc(quotedPaths(hook.Command), isProgram) {
					found = had + 1
					reading.bySettings = true
					break scan
				}
			}
		}
		if found == had {
			missing = append(missing, event)
		}
	}
	reading.found = found
	reading.waits = slices.Contains(folder, hookWaitEvent)
	reading.takes = slices.Contains(folder, hookInletEvent)
	switch {
	case found == 0:
		reading.state, reading.text = HookAbsent, "not installed"
	case found < len(file.events):
		reading.state, reading.text = HookPartial, fmt.Sprintf("partial (%d of %d events)", found, len(file.events))
		reading.missing = missing
	case file.provider == "codex":
		reading.state, reading.text = HookInstalled, "installed (trust it with /hooks in Codex)"
	default:
		reading.state, reading.text = HookInstalled, "installed"
	}
	return reading
}

// hookStatus is what `hooks status` says of one program, and where its hooks are.
func hookStatus(file hookFile, executable string) (text, path string) {
	switch reading := readHooks(file, executable); {
	case reading.byFolder && reading.bySettings:
		return reading.text, file.folder + " and " + file.path
	case reading.byFolder:
		return reading.text, file.folder
	default:
		return reading.text, file.path
	}
}

// applyHooks adds or removes this agent's entries, leaving everything else in
// the file as it was.
func applyHooks(editor *settingsEditor, file hookFile, executable string, install, dryRun bool, out io.Writer) error {
	change := func(before []byte, exists bool) ([]byte, error) {
		if file.provider != "opencode" {
			return mergeHooks(before, file.provider, executable, file.events, install)
		}
		if exists && !bytes.HasPrefix(before, []byte(opencodePluginMarker)) {
			return nil, errors.New("a plugin of that name exists and was not written by pdmux-agent; leaving it")
		}
		if !install {
			return nil, nil
		}
		return []byte(opencodePlugin(executable)), nil
	}
	after, changed, err := editor.edit(file.settings(), dryRun, change)
	if err != nil {
		return err
	}
	if !changed {
		fmt.Fprintf(out, "%-9s unchanged  %s\n", file.provider, file.path)
		return nil
	}
	verb := "installed"
	if !install {
		verb = "removed"
	}
	if dryRun {
		fmt.Fprintf(out, "%-9s would be %s  %s\n", file.provider, verb, file.path)
		if after != nil {
			fmt.Fprintf(out, "%s\n", after)
		}
		return nil
	}
	fmt.Fprintf(out, "%-9s %s  %s\n", file.provider, verb, file.path)
	return nil
}

// mergeHooks returns the settings with this agent's hook entries added for
// events, or removed. Every other byte stays as it was (jsonText); an object or
// list this removal empties is dropped, and a file left holding nothing is
// removed (nil). Install also removes this agent's entry from a gated event
// not in events: an earlier install may have written it for a newer CLI.
func mergeHooks(before []byte, provider, executable string, events []string, install bool) ([]byte, error) {
	text, err := newJSONText(before)
	if err != nil {
		return nil, err
	}
	hooks, present, err := text.find("hooks")
	if err != nil {
		return nil, err
	}
	if present && hooks.kind != '{' {
		return nil, errors.New("`hooks` is not an object, so not editing it")
	}
	wanted := make(map[string]bool, len(events))
	var visit []string
	if install {
		visit = append(visit, events...)
		for _, event := range events {
			wanted[event] = true
		}
		for _, gated := range gatedHookEvents[provider] {
			if !wanted[gated.Name] {
				visit = append(visit, gated.Name)
			}
		}
	} else {
		for _, member := range hooks.members {
			visit = append(visit, member.key)
		}
	}
	command := hookCommand(executable, provider)
	for _, event := range visit {
		has, err := cutOurs(text, event, provider, command, wanted[event])
		if err != nil {
			return nil, err
		}
		if wanted[event] && !has {
			if err := addOurs(text, event, command); err != nil {
				return nil, err
			}
		}
	}
	if len(text.root().members) == 0 {
		return nil, nil
	}
	return text.data, nil
}

// cutOurs takes this agent's commands out of one event's groups, with every list
// and object that leaves empty. With keep, the first one found becomes what install
// would write, where it stands, and has says it is there.
func cutOurs(text *jsonText, event, provider, command string, keep bool) (has bool, err error) {
	list, ok, err := text.find("hooks", event)
	if err != nil || !ok {
		return false, err
	}
	if list.kind != '[' {
		return false, fmt.Errorf("`hooks.%s` is not a list, so not editing it", event)
	}
	// From the end, so that an index still to come is not moved by a cut.
	for g := len(list.members) - 1; g >= 0; g-- {
		group, _, err := text.find("hooks", event, g, "hooks")
		if err != nil {
			return false, err
		}
		if group.kind != '[' {
			continue // not a shape we know: somebody else's, kept as it is
		}
		for h := len(group.members) - 1; h >= 0; h-- {
			entry, ok := entryOf(text, event, g, h)
			if !ok || !ours(entry.Command, provider) {
				continue
			}
			if keep && !has {
				has = true
				err = correctOurs(text, entry, command, "hooks", event, g, "hooks", h)
			} else {
				err = cutEntry(text, event, g, h)
			}
			if err != nil {
				return false, err
			}
		}
	}
	return has, nil
}

// writtenEntry is the part of an entry that says whose it is. The timeout is taken as it
// is written, so one a person made `2.5` does not make the entry somebody else's.
type writtenEntry struct {
	Command string          `json:"command"`
	Timeout json.RawMessage `json:"timeout"`
}

func entryOf(text *jsonText, event string, group, hook int) (entry writtenEntry, ok bool) {
	at, ok, err := text.find("hooks", event, group, "hooks", hook)
	return entry, err == nil && ok && json.Unmarshal(text.raw(at), &entry) == nil
}

// correctOurs brings an entry an earlier install wrote to what this one writes,
// changing only the values that differ.
func correctOurs(text *jsonText, entry writtenEntry, command string, path ...any) error {
	if entry.Command != command {
		at, _, err := text.find(append(path, "command")...)
		if err != nil {
			return err
		}
		text.replace(at, []byte(jsString(command)))
	}
	seconds := compactJSON(hookTimeoutSeconds)
	if bytes.Equal(entry.Timeout, seconds) {
		return nil
	}
	if at, ok, err := text.find(append(path, "timeout")...); err != nil {
		return err
	} else if ok {
		text.replace(at, seconds)
		return nil
	}
	return text.add(seconds, "timeout", path...)
}

// cutEntry takes one entry out, or the group, event or `hooks` it was the last of. A
// group's matcher means nothing without a hook to run, so it goes with the group.
func cutEntry(text *jsonText, event string, group, hook int) error {
	for _, level := range []struct {
		index int
		path  []any
	}{{hook, []any{"hooks", event, group, "hooks"}}, {group, []any{"hooks", event}}} {
		if from, _, err := text.find(level.path...); err != nil || len(from.members) > 1 {
			if err != nil {
				return err
			}
			return text.cut(level.index, level.path...)
		}
	}
	if hooks, _, err := text.find("hooks"); err != nil {
		return err
	} else if len(hooks.members) > 1 {
		return text.cutKey(event, "hooks")
	}
	return text.cutKey("hooks")
}

// addOurs appends this agent's entry to event, making what is missing on the way.
func addOurs(text *jsonText, event, command string) error {
	group := compactJSON(hookGroup{Hooks: []hookEntry{{Type: "command", Command: command, Timeout: hookTimeoutSeconds}}})
	if _, ok, err := text.find("hooks", event); err != nil {
		return err
	} else if ok {
		return text.add(group, "", "hooks", event)
	}
	list := append(append([]byte("["), group...), ']')
	if _, ok, err := text.find("hooks"); err != nil {
		return err
	} else if ok {
		return text.add(list, event, "hooks")
	}
	return text.add([]byte("{"+jsString(event)+":"+string(list)+"}"), "hooks")
}

// statuslineStorePath is where install keeps the status line it replaced: beside the
// settings file, which is where `usage statusline` looks for it (CLAUDE_CONFIG_DIR).
func statuslineStorePath(settingsPath string) string {
	return filepath.Join(filepath.Dir(settingsPath), statuslineStoreName)
}

// readStatusline is a settings file's `statusLine`: its text (nil when absent or
// null), where that is, and its command.
func readStatusline(text *jsonText) (line jsonNode, has bool, command string, err error) {
	line, ok, err := text.find("statusLine")
	if err != nil || !ok || string(text.raw(line)) == "null" {
		return line, false, "", err
	}
	if line.kind != '{' {
		return line, false, "", errors.New("`statusLine` is not an object")
	}
	if at, ok, err := text.find("statusLine", "command"); err != nil {
		return line, false, "", err
	} else if ok {
		_ = json.Unmarshal(text.raw(at), &command)
	}
	return line, true, command, nil
}

func statuslineStatus(settingsPath, executable string) string {
	data, err := readSettings(settingsPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "unreadable (" + err.Error() + ")"
	}
	text, err := newJSONText(data)
	if err != nil {
		return "unreadable (" + err.Error() + ")"
	}
	_, has, command, err := readStatusline(text)
	switch {
	case err != nil:
		return "unreadable (" + err.Error() + ")"
	case !has || !statuslineOurs(command):
		return "not wrapped"
	case command != statuslineCommand(executable):
		return "wrapped for another binary"
	}
	data, err = os.ReadFile(statuslineStorePath(settingsPath))
	switch {
	case err != nil:
		return "wrapped, but your own status line was not recorded"
	case bytes.Equal(bytes.TrimSpace(data), []byte("null")):
		return "wrapped (you had no status line of your own)"
	}
	return "wrapped (your status line runs inside it)"
}

// applyStatusline wraps Claude Code's status line in `usage statusline`, or puts the
// person's own back.
//
// ⚠ NEVER TWICE. A status line that is already this wrapper is left as it is (only
// its binary path follows the one installing), and the kept original is not touched:
// wrapping the wrapper would record the wrapper as the person's own status line and
// lose theirs for good. The original is written before settings.json, so a failure
// between the two leaves a status line that still works.
func applyStatusline(editor *settingsEditor, file hookFile, executable string, install, dryRun bool, out io.Writer) error {
	say := func(format string, args ...any) {
		fmt.Fprintf(out, "%-9s statusline "+format+"\n", append([]any{"claude"}, args...)...)
	}
	if install && runtime.GOOS == "windows" {
		// Claude Code runs a Windows status line through Git Bash or PowerShell, and
		// the wrapper runs the original with /bin/sh.
		say("left as it is (not wrapped on Windows)  %s", file.path)
		return nil
	}
	storePath := statuslineStorePath(file.path)
	// What the change found, for after the file is written. It may run more than once.
	var kept []byte // the person's own status line, to keep before the wrapper goes in
	var left, note string
	var wrapped bool
	change := func(before []byte, exists bool) ([]byte, error) {
		kept, left, note = nil, "", ""
		asItWas := before
		if !exists {
			asItWas = nil
		}
		text, err := newJSONText(before)
		if err != nil {
			return nil, err
		}
		line, has, command, err := readStatusline(text)
		if err != nil {
			return nil, err
		}
		wrapped = has && statuslineOurs(command)
		if !install {
			if !wrapped {
				return asItWas, nil
			}
			original, readErr := os.ReadFile(storePath)
			original = bytes.TrimSpace(original)
			if readErr == nil && len(original) > 0 && original[0] == '{' && json.Valid(original) {
				text.replace(line, underIndent(original, text.lineIndent(line.start)))
				return text.data, nil
			}
			if readErr != nil || string(original) != "null" {
				note = fmt.Sprintf("%-9s statusline: your own was not recorded in %s, so none is put back\n", "claude", storePath)
			}
			if err := text.cutKey("statusLine"); err != nil {
				return nil, err
			}
			if len(text.root().members) == 0 {
				return nil, nil
			}
			return text.data, nil
		}
		wrapper := statuslineCommand(executable)
		switch {
		case wrapped && command == wrapper:
			left = "unchanged"
			return asItWas, nil
		case has:
			var kind string
			if at, ok, _ := text.find("statusLine", "type"); ok {
				_ = json.Unmarshal(text.raw(at), &kind)
			}
			if !wrapped && (kind != "command" || strings.TrimSpace(command) == "") {
				left = "left as it is (not a command)"
				return asItWas, nil
			}
			if !wrapped {
				kept = append(text.raw(line), '\n')
			}
			at, _, err := text.find("statusLine", "command")
			if err != nil {
				return nil, err
			}
			text.replace(at, []byte(jsString(wrapper)))
		default:
			kept = []byte("null\n")
			added := []byte(`{"type":"command","command":` + jsString(wrapper) + `}`)
			if line.end > line.start { // `"statusLine": null`
				if err := text.cutKey("statusLine"); err != nil {
					return nil, err
				}
			}
			if err := text.add(added, "statusLine"); err != nil {
				return nil, err
			}
		}
		// ⚠ THE ORIGINAL IS KEPT BEFORE THE WRAPPER GOES IN, so a failure between the
		// two leaves a status line that still works.
		if kept != nil && !dryRun {
			if err := keepBackup(storePath, kept); err != nil {
				return nil, fmt.Errorf("could not keep your status line first: %w", err)
			}
		}
		return text.data, nil
	}
	after, changed, err := editor.edit(file.settings(), dryRun, change)
	if err != nil {
		return err
	}
	fmt.Fprint(out, note)
	if !install && !wrapped {
		// A wrapper the person has since replaced leaves only a stale copy behind.
		if !dryRun {
			if err := os.Remove(storePath); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		say("not wrapped  %s", file.path)
		return nil
	}
	if !changed {
		if left == "" {
			left = "unchanged"
		}
		say("%s  %s", left, file.path)
		return nil
	}
	verb := "wrapped"
	if !install {
		verb = "restored"
	}
	if dryRun {
		say("would be %s  %s", verb, file.path)
		if after != nil {
			fmt.Fprintf(out, "%s\n", after)
		}
		if kept != nil {
			fmt.Fprintf(out, "%-9s your status line would be kept in %s:\n%s\n", "claude", storePath, kept)
		}
		return nil
	}
	if !install {
		if err := os.Remove(storePath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	say("%s  %s", verb, file.path)
	return nil
}

// underIndent is a kept status line as it stands in the file again. A copy an earlier
// version kept starts its lines at the margin, so they move under the member's own
// indentation; one kept as it stood closes there already.
func underIndent(value []byte, indent string) []byte {
	at := bytes.LastIndexByte(value, '\n')
	if at < 0 || string(value[at+1:]) != "}" {
		return value
	}
	return bytes.ReplaceAll(value, []byte("\n"), []byte("\n"+indent))
}

// orderedObject is a JSON object that keeps its keys in the order it read
// them, so rewriting one key leaves the rest of a person's file as it was.
type orderedObject struct {
	keys   []string
	values map[string]json.RawMessage
}

func parseObject(data []byte) (*orderedObject, error) {
	if data == nil {
		return nil, errors.New("absent")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	if delim, ok := token.(json.Delim); !ok || delim != '{' {
		return nil, errors.New("not an object")
	}
	object := &orderedObject{values: map[string]json.RawMessage{}}
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		key, _ := token.(string)
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, err
		}
		object.set(key, value)
	}
	if _, err := decoder.Token(); err != nil {
		return nil, err
	}
	if decoder.More() {
		return nil, errors.New("trailing data")
	}
	return object, nil
}

func (o *orderedObject) get(key string) json.RawMessage {
	if o == nil {
		return nil
	}
	return o.values[key]
}

func (o *orderedObject) set(key string, value json.RawMessage) {
	if _, ok := o.values[key]; !ok {
		o.keys = append(o.keys, key)
	}
	o.values[key] = value
}

// jsString is value as a JSON string, with `&`, `<` and `>` as themselves.
func jsString(value string) string { return string(compactJSON(value)) }

func compactJSON(value any) []byte {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
	return bytes.TrimSpace(out.Bytes())
}

// opencodePlugin reports opencode's state to the agent. It runs inside
// opencode (1.19.6, checked 2026-12-09), which loads a V1 plugin object from
// 1.18.29 on and sends `session.status` (busy/idle/retry), `permission.asked`,
// `permission.replied` and `session.idle`; `chat.params` carries the model. The question
// tool's dialog is `question.asked` ({id, sessionID, questions}), then `question.replied` or
// `question.rejected` ({sessionID, requestID}) (1.19.6, 2026-12-26). An opencode that has
// not got them sends none, and is reported as before.
//
// With more than one agent file (a home several machines share), the plugin calls the
// first that is here.
func opencodePlugin(binaries ...string) string {
	files, agent := "", jsString(binaries[0])
	if len(binaries) > 1 {
		files = "import { existsSync } from \"node:fs\";\n"
		agent = string(compactJSON(binaries)) + ".find((file) => existsSync(file)) || " + agent
	}
	return opencodePluginMarker + `
// It tells the pdmux agent on this host what this opencode session is doing.
import { spawn } from "node:child_process";
` + files + `
const AGENT = ` + agent + `;

export const PdmuxActivity = async ({ client } = {}) => {
  let last = "";
  let model = "";
  // The conversation a person last wrote in, never a subagent's, and whether a process waits
  // for its notes. That process ends with 2 and a line when the session is to hear of one.
  let root = "";
  let waiting = false;
  // The texts this plugin puts in, until opencode reports them: no person typed them, so they
  // say nothing of what the screen shows.
  const mine = [];
  const put = async (id, text) => {
    const own = { id, text };
    mine.push(own);
    const drop = () => { if (mine.includes(own)) mine.splice(mine.indexOf(own), 1); };
    try {
      const answer = await client.session.promptAsync({ path: { id }, body: { parts: [{ type: "text", text }] } });
      if (answer?.response && !answer.response.ok) drop();
      return answer;
    } catch (error) {
      drop();
      throw error;
    }
  };
  // What the person writes in pdmux's chat, as their own prompt in the conversation it was
  // written in. Only the agent's own process, started here, hands a text over.
  let taking = false;
  const say = (id, outcome) => {
    try {
      const child = spawn(AGENT, ["hook", "opencode", "inlet", id, outcome], { stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
    } catch {}
  };
  const give = async ({ id, conversation, text }) => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
    let outcome = "later";
    try {
      const { data: session } = await client.session.get({ path: { id: conversation } });
      const { data: states } = await client.session.status();
      if (session?.id !== conversation || session.parentID || conversation !== root) outcome = "gone";
      else if (!asking.size && states && (states[conversation]?.type ?? "idle") === "idle") {
        outcome = "unsure";
        const { response } = await put(conversation, text);
        if (response?.ok) outcome = "taken";
        else if (response?.status === 404) outcome = "gone";
      }
    } catch {}
    say(id, outcome);
  };
  const take = (wait = 1000) => {
    if (taking || typeof client?.session?.promptAsync !== "function") return;
    taking = true;
    const began = Date.now();
    const again = (code) => {
      if (!taking) return;
      taking = false;
      if (code === 0) return;
      setTimeout(take, wait, Date.now() - began > 60000 ? 1000 : Math.min(wait * 2, 60000)).unref?.();
    };
    try {
      let rest = "";
      const child = spawn(AGENT, ["hook", "opencode", "inlet"], { stdio: ["ignore", "pipe", "ignore"] });
      child.on("error", again);
      child.stdout.on("data", (data) => {
        rest += data;
        for (let at; (at = rest.indexOf("\n")) >= 0; ) {
          const line = rest.slice(0, at);
          rest = rest.slice(at + 1);
          try {
            if (line) void give(JSON.parse(line));
          } catch {}
        }
      });
      child.on("close", again);
      child.unref();
    } catch {
      again();
    }
  };
  const wait = () => {
    if (waiting || !root || typeof client?.session?.promptAsync !== "function") return;
    waiting = true;
    try {
      let line = "";
      const child = spawn(AGENT, ["hook", "opencode", "wait"], { stdio: ["ignore", "ignore", "pipe"] });
      child.on("error", () => { waiting = false; });
      child.stderr.on("data", (data) => { if (line.length < 4096) line += data; });
      child.on("close", (code) => {
        waiting = false;
        if (code !== 2 || !line.trim()) return;
        put(root, line.trim()).then(wait, () => {});
      });
      child.unref();
    } catch {
      waiting = false;
    }
  };
  const send = (payload) => {
    try {
      const child = spawn(AGENT, ["hook", "opencode"], { stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", () => {});
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(payload));
    } catch {}
  };
  // The questions nobody has answered yet, by request. While one is open, what else opencode
  // does (a subagent's end, a retry) does not hide it. Of several, opencode's dialog shows the
  // first by session and then by request (1.19.6), and that one is told of.
  const asking = new Map();
  let told = "";
  const question = () => {
    const before = (a, b) => a[1].sessionID === b[1].sessionID ? a[0] < b[0] : a[1].sessionID < b[1].sessionID;
    const [id, asked] = [...asking].reduce((a, b) => before(b, a) ? b : a);
    if (id === told) return;
    told = id;
    last = "waiting";
    send({ event: "question.asked", state: last, model, id, questions: asked.questions });
  };
  // What is left when questions went: the next one, or what opencode does.
  const left = (event, state) => {
    if (asking.size) return question();
    told = "";
    report(event, state);
  };
  // A session that ended its turn or was deleted asks nothing any more.
  const over = (sessionID) => {
    for (const [id, asked] of asking) if (asked.sessionID === sessionID) asking.delete(id);
  };
  // The session of the permission asked last, while it is open.
  let permission = "";
  const report = (event, state) => {
    if (asking.size || state === last) return;
    last = state;
    send({ event, state, model });
  };
  // Read just the event's message. A child session, synthetic context, reasoning,
  // tool output and intermediate messages do not belong to the conversation.
  const message = async (info, parts) => {
    const id = info?.sessionID, messageID = info?.id, role = info?.role;
    if (!client || !id || !messageID || (role !== "user" && role !== "assistant")) return;
    const signal = AbortSignal.timeout(1000);
    const { data: session } = await client.session.get({ path: { id }, signal });
    if (session?.id !== id || session.parentID) return;
    const own = role === "user" ? mine.findIndex((m) => m.id === id && parts.some((p) => p.text === m.text)) : -1;
    if (own >= 0) mine.splice(own, 1);
    // Only a person's prompt shows that the terminal has this conversation: after /new an answer
    // may end, or a text of this plugin's go in, where nobody looks.
    const typed = role === "user" && own < 0;
    if (typed) {
      root = id;
      wait();
      take();
    }
    if (role === "assistant") {
      const { data } = await client.session.message({ path: { id, messageID }, signal });
      if (data?.info?.id !== messageID || data.info.sessionID !== id || data.info.role !== role) return;
      parts = data.parts;
    }
    const text = parts.filter(p => p.type === "text" && !p.synthetic && !p.ignored && typeof p.text === "string")
      .map(p => p.text).join("\n");
    if (text.trim()) send({ event: "conversation.message", state: last, model, primary: true, on_screen: typed, session_id: id, messageID, role, text });
  };
  report("plugin.init", "idle");
  return {
    "chat.message": async (_, output) => {
      if (output?.message?.role === "user") void message(output.message, output.parts).catch(() => {});
    },
    event: async ({ event }) => {
      switch (event.type) {
        case "message.updated": {
          const info = event.properties?.info;
          if (info?.role === "assistant" && info.time?.completed && info.finish === "stop" && !info.error && !info.summary)
            void message(info).catch(() => {});
          break;
        }
        case "session.status": {
          const status = event.properties && event.properties.status && event.properties.status.type;
          if (status === "busy" || status === "retry") report(event.type, "busy");
          else if (status === "idle") {
            over(event.properties.sessionID);
            left(event.type, "idle");
            wait();
          }
          break;
        }
        case "permission.asked":
          permission = event.properties?.sessionID ?? "";
          report(event.type, "waiting");
          break;
        case "permission.replied":
          permission = "";
          report(event.type, "busy");
          break;
        case "question.asked": {
          const { id, sessionID, questions } = event.properties ?? {};
          if (!id || !Array.isArray(questions)) break;
          asking.set(id, { sessionID, questions });
          question();
          break;
        }
        case "question.replied":
        case "question.rejected":
          if (!asking.delete(event.properties?.requestID)) break;
          left(event.type, "busy");
          break;
        case "session.idle":
          over(event.properties?.sessionID);
          left(event.type, "idle");
          break;
        case "session.deleted": {
          // opencode says nothing else of a question or a permission that went with its session.
          const id = event.properties?.info?.id;
          const asked = asking.size;
          over(id);
          if (asking.size < asked || id && id === permission) left("session.idle", "idle");
          if (id === permission) permission = "";
          break;
        }
      }
    },
    "chat.params": async (input) => {
      const chosen = input && input.model;
      if (chosen && chosen.id) model = chosen.providerID ? chosen.providerID + "/" + chosen.id : chosen.id;
    },
  };
};
`
}

// opencodeBinaries are the agent files a plugin this agent wrote tries.
func opencodeBinaries(plugin string) []string {
	_, line, _ := strings.Cut(plugin, "\nconst AGENT = ")
	line, _, _ = strings.Cut(line, "\n")
	var one string
	if list, _, many := strings.Cut(line, ".find("); many {
		var binaries []string
		_ = json.Unmarshal([]byte(list), &binaries)
		return binaries
	}
	if json.Unmarshal([]byte(strings.TrimSuffix(line, ";")), &one) != nil || one == "" {
		return nil
	}
	return []string{one}
}
