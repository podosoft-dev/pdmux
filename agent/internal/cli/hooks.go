package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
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
	path := ""
	for _, dir := range filepath.SplitList(getenv("PATH")) {
		candidate := filepath.Join(dir, hookCommands[provider])
		if info, err := os.Stat(candidate); dir != "" && filepath.IsAbs(dir) && err == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0 {
			path = candidate
			break
		}
	}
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
accurate than reading its screen. install merges only entries it owns into the
CLI's settings and prints what it changed; uninstall removes exactly those.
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
	path     string
	// events are the events install writes and status expects.
	events []string
}

func commandHooks(argv []string, deps Deps) int {
	if len(argv) == 0 {
		fmt.Fprint(deps.Stderr, hooksHelp)
		return exitRefused
	}
	action := argv[0]
	providers := []string{"claude", "codex", "opencode"}
	project, dryRun, noStatusline := "", false, false
	for i := 1; i < len(argv); i++ {
		switch argv[i] {
		case "--dry-run":
			dryRun = true
		case "--no-statusline":
			noStatusline = true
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
			providers = []string{argv[i]}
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
	for _, provider := range providers {
		file := hookFileFor(provider, project, deps.Home, getenv)
		version := cliVersion(provider, deps, getenv)
		var left []gatedHookEvent
		file.events, left = installableEvents(provider, version)
		// The status line is the account's, not a project's: only your own settings carry it.
		wrapStatusline := provider == "claude" && project == ""
		var err error
		switch action {
		case "status":
			fmt.Fprintf(deps.Stdout, "%-9s %s  %s\n", provider, hookStatus(file, deps.Executable), file.path)
			if wrapStatusline {
				fmt.Fprintf(deps.Stdout, "%-9s statusline %s  %s\n", provider, statuslineStatus(file.path, deps.Executable), file.path)
			}
			continue
		case "install":
			err = applyHooks(file, deps.Executable, true, dryRun, deps.Stdout)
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
				err = applyStatusline(file.path, deps.Executable, true, dryRun, deps.Stdout)
			}
		case "uninstall":
			if wrapStatusline {
				err = applyStatusline(file.path, deps.Executable, false, dryRun, deps.Stdout)
			}
			if err == nil {
				err = applyHooks(file, deps.Executable, false, dryRun, deps.Stdout)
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
	switch provider {
	case "claude":
		if project != "" {
			file.path = filepath.Join(project, ".claude", "settings.local.json")
		} else if dir := getenv("CLAUDE_CONFIG_DIR"); dir != "" {
			file.path = filepath.Join(dir, "settings.json")
		} else {
			file.path = filepath.Join(home, ".claude", "settings.json")
		}
	case "codex":
		if project != "" {
			file.path = filepath.Join(project, ".codex", "hooks.json")
		} else if dir := getenv("CODEX_HOME"); dir != "" {
			file.path = filepath.Join(dir, "hooks.json")
		} else {
			file.path = filepath.Join(home, ".codex", "hooks.json")
		}
	case "opencode":
		if project != "" {
			file.path = filepath.Join(project, ".opencode", "plugins", "pdmux-activity.js")
		} else if dir := getenv("XDG_CONFIG_HOME"); dir != "" {
			file.path = filepath.Join(dir, "opencode", "plugins", "pdmux-activity.js")
		} else {
			file.path = filepath.Join(home, ".config", "opencode", "plugins", "pdmux-activity.js")
		}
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
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errNotRegular
	}
	if info.Size() > maxSettingsBytes {
		return nil, errTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(f, maxSettingsBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxSettingsBytes {
		return nil, errTooLarge
	}
	return data, nil
}

// readHooks reads one CLI's settings file and says how many of the events install
// would write for it are there. It is the one reader: `hooks status` prints its
// text, the agent's report sends its state, so the two cannot disagree.
func readHooks(file hookFile, executable string) hookReading {
	data, err := readSettings(file.path)
	if errors.Is(err, os.ErrNotExist) {
		return hookReading{state: HookAbsent, expected: len(file.events), text: "not installed"}
	}
	if err != nil {
		return hookReading{state: HookUnknown, text: "unreadable (" + err.Error() + ")"}
	}
	if file.provider == "opencode" {
		switch {
		case !bytes.HasPrefix(data, []byte(opencodePluginMarker)):
			return hookReading{state: HookAbsent, text: "not installed (a file of that name is not ours)"}
		case !bytes.Contains(data, []byte(jsString(executable))):
			return hookReading{state: HookAbsent, text: "installed for another binary"}
		}
		return hookReading{state: HookInstalled, text: "installed"}
	}
	settings, err := parseObject(data)
	if err != nil {
		return hookReading{state: HookUnknown, text: "unreadable (" + err.Error() + ")"}
	}
	found := 0
	var missing []string
	hooks, _ := parseObject(settings.get("hooks"))
	for _, event := range file.events {
		if hooks == nil {
			missing = append(missing, event)
			continue
		}
		var groups []struct {
			Hooks []struct {
				Command string `json:"command"`
			} `json:"hooks"`
		}
		_ = json.Unmarshal(hooks.get(event), &groups)
		had := found
	scan:
		for _, group := range groups {
			for _, hook := range group.Hooks {
				if hook.Command == hookCommand(executable, file.provider) {
					found++
					break scan
				}
			}
		}
		if found == had {
			missing = append(missing, event)
		}
	}
	reading := hookReading{found: found, expected: len(file.events)}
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

func hookStatus(file hookFile, executable string) string {
	return readHooks(file, executable).text
}

// applyHooks adds or removes this agent's entries, leaving everything else in
// the file as it was.
func applyHooks(file hookFile, executable string, install, dryRun bool, out io.Writer) error {
	before, err := os.ReadFile(file.path)
	exists := err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var after []byte
	if file.provider == "opencode" {
		if exists && !bytes.HasPrefix(before, []byte(opencodePluginMarker)) {
			return errors.New("a plugin of that name exists and was not written by pdmux-agent; leaving it")
		}
		if install {
			after = []byte(opencodePlugin(executable))
		}
	} else {
		after, err = mergeHooks(before, file.provider, executable, file.events, install)
		if err != nil {
			return err
		}
	}
	if exists && bytes.Equal(before, after) || !exists && after == nil {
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
	if after == nil {
		if err := os.Remove(file.path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	} else if err := writeAtomic(file.path, after, exists); err != nil {
		return err
	}
	fmt.Fprintf(out, "%-9s %s  %s\n", file.provider, verb, file.path)
	return nil
}

// mergeHooks returns the settings with this agent's hook entries added for
// events, or removed. Other keys keep their order and values; an object or
// list this removal empties is dropped, and a file left holding nothing is
// removed (nil). Install also removes this agent's entry from a gated event
// not in events: an earlier install may have written it for a newer CLI.
func mergeHooks(before []byte, provider, executable string, events []string, install bool) ([]byte, error) {
	settings := &orderedObject{values: map[string]json.RawMessage{}}
	if len(bytes.TrimSpace(before)) > 0 {
		parsed, err := parseObject(before)
		if err != nil {
			return nil, fmt.Errorf("not a JSON object, so not editing it: %w", err)
		}
		settings = parsed
	}
	hooks := &orderedObject{values: map[string]json.RawMessage{}}
	if raw := settings.get("hooks"); raw != nil {
		parsed, err := parseObject(raw)
		if err != nil {
			return nil, fmt.Errorf("`hooks` is not an object: %w", err)
		}
		hooks = parsed
	}
	wanted := make(map[string]bool, len(events))
	for _, event := range events {
		wanted[event] = true
	}
	visit := append([]string(nil), events...)
	for _, gated := range gatedHookEvents[provider] {
		if !wanted[gated.Name] {
			visit = append(visit, gated.Name)
		}
	}
	if !install {
		visit = append([]string(nil), hooks.keys...)
	}
	for _, event := range visit {
		var groups []json.RawMessage
		if raw := hooks.get(event); raw != nil {
			if err := json.Unmarshal(raw, &groups); err != nil {
				return nil, fmt.Errorf("`hooks.%s` is not a list: %w", event, err)
			}
		}
		kept := make([]json.RawMessage, 0, len(groups)+1)
		for _, group := range groups {
			stripped, err := stripOurs(group, provider)
			if err != nil {
				return nil, err
			}
			if stripped != nil {
				kept = append(kept, stripped)
			}
		}
		if install && wanted[event] {
			entry, _ := json.Marshal(hookGroup{Hooks: []hookEntry{{
				Type: "command", Command: hookCommand(executable, provider), Timeout: hookTimeoutSeconds,
			}}})
			kept = append(kept, entry)
		}
		if len(kept) == 0 {
			hooks.remove(event)
			continue
		}
		list, err := json.Marshal(kept)
		if err != nil {
			return nil, err
		}
		hooks.set(event, list)
	}
	if len(hooks.keys) == 0 {
		settings.remove("hooks")
	} else {
		encoded, err := hooks.MarshalJSON()
		if err != nil {
			return nil, err
		}
		settings.set("hooks", encoded)
	}
	if len(settings.keys) == 0 {
		return nil, nil
	}
	compact, err := settings.MarshalJSON()
	if err != nil {
		return nil, err
	}
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, compact, "", "  "); err != nil {
		return nil, err
	}
	pretty.WriteByte('\n')
	return pretty.Bytes(), nil
}

// stripOurs removes this agent's commands from one matcher group: nil when the
// group held nothing else.
func stripOurs(group json.RawMessage, provider string) (json.RawMessage, error) {
	object, err := parseObject(group)
	if err != nil {
		// Not a shape we know: somebody else's, kept as it is.
		return group, nil
	}
	var hooks []json.RawMessage
	if json.Unmarshal(object.get("hooks"), &hooks) != nil {
		return group, nil
	}
	kept := hooks[:0:0]
	for _, hook := range hooks {
		var command struct {
			Command string `json:"command"`
		}
		if json.Unmarshal(hook, &command) == nil && ours(command.Command, provider) {
			continue
		}
		kept = append(kept, hook)
	}
	if len(kept) == len(hooks) {
		return group, nil
	}
	if len(kept) == 0 {
		return nil, nil
	}
	list, err := json.Marshal(kept)
	if err != nil {
		return nil, err
	}
	object.set("hooks", list)
	return object.MarshalJSON()
}

// statuslineStorePath is where install keeps the status line it replaced: beside the
// settings file, which is where `usage statusline` looks for it (CLAUDE_CONFIG_DIR).
func statuslineStorePath(settingsPath string) string {
	return filepath.Join(filepath.Dir(settingsPath), statuslineStoreName)
}

// readStatusline is the settings file and its `statusLine`: the object (nil when
// absent or null) and its command.
func readStatusline(settingsPath string) (settings *orderedObject, exists bool, line *orderedObject, command string, err error) {
	before, err := os.ReadFile(settingsPath)
	exists = err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, false, nil, "", err
	}
	settings = &orderedObject{values: map[string]json.RawMessage{}}
	if len(bytes.TrimSpace(before)) > 0 {
		if settings, err = parseObject(before); err != nil {
			return nil, exists, nil, "", fmt.Errorf("not a JSON object, so not editing it: %w", err)
		}
	}
	raw := settings.get("statusLine")
	if raw == nil || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return settings, exists, nil, "", nil
	}
	if line, err = parseObject(raw); err != nil {
		return settings, exists, nil, "", fmt.Errorf("`statusLine` is not an object: %w", err)
	}
	_ = json.Unmarshal(line.get("command"), &command)
	return settings, exists, line, command, nil
}

func statuslineStatus(settingsPath, executable string) string {
	_, _, line, command, err := readStatusline(settingsPath)
	switch {
	case err != nil:
		return "unreadable (" + err.Error() + ")"
	case line == nil || !statuslineOurs(command):
		return "not wrapped"
	case command != statuslineCommand(executable):
		return "wrapped for another binary"
	}
	data, err := os.ReadFile(statuslineStorePath(settingsPath))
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
func applyStatusline(settingsPath, executable string, install, dryRun bool, out io.Writer) error {
	settings, exists, line, command, err := readStatusline(settingsPath)
	if err != nil {
		return err
	}
	storePath := statuslineStorePath(settingsPath)
	wrapped := line != nil && statuslineOurs(command)
	var store []byte
	if install {
		if runtime.GOOS == "windows" {
			// Claude Code runs a Windows status line through Git Bash or PowerShell, and
			// the wrapper runs the original with /bin/sh.
			fmt.Fprintf(out, "%-9s statusline left as it is (not wrapped on Windows)  %s\n", "claude", settingsPath)
			return nil
		}
		next := &orderedObject{values: map[string]json.RawMessage{}}
		switch {
		case wrapped && command == statuslineCommand(executable):
			fmt.Fprintf(out, "%-9s statusline unchanged  %s\n", "claude", settingsPath)
			return nil
		case wrapped:
			next = line
		case line != nil:
			var kind string
			if raw := line.get("type"); raw != nil && json.Unmarshal(raw, &kind) != nil || kind != "command" || strings.TrimSpace(command) == "" {
				fmt.Fprintf(out, "%-9s statusline left as it is (not a command)  %s\n", "claude", settingsPath)
				return nil
			}
			if store, err = indentJSON(settings.get("statusLine")); err != nil {
				return err
			}
			for _, key := range line.keys {
				next.set(key, line.get(key))
			}
		default:
			store = []byte("null\n")
			next.set("type", json.RawMessage(`"command"`))
		}
		next.set("command", json.RawMessage(jsString(statuslineCommand(executable))))
		encoded, err := next.MarshalJSON()
		if err != nil {
			return err
		}
		settings.set("statusLine", encoded)
	} else {
		if !wrapped {
			// A wrapper the person has since replaced leaves only a stale copy behind.
			if _, err := os.Stat(storePath); err == nil && !dryRun {
				if err := os.Remove(storePath); err != nil {
					return err
				}
			}
			fmt.Fprintf(out, "%-9s statusline not wrapped  %s\n", "claude", settingsPath)
			return nil
		}
		original, readErr := os.ReadFile(storePath)
		var kept *orderedObject
		if readErr == nil && !bytes.Equal(bytes.TrimSpace(original), []byte("null")) {
			kept, _ = parseObject(bytes.TrimSpace(original))
		}
		if kept != nil {
			encoded, err := kept.MarshalJSON()
			if err != nil {
				return err
			}
			settings.set("statusLine", encoded)
		} else {
			if readErr != nil || !bytes.Equal(bytes.TrimSpace(original), []byte("null")) {
				fmt.Fprintf(out, "%-9s statusline: your own was not recorded in %s, so none is put back\n", "claude", storePath)
			}
			settings.remove("statusLine")
		}
	}
	var after []byte
	if len(settings.keys) > 0 {
		encoded, err := settings.MarshalJSON()
		if err != nil {
			return err
		}
		if after, err = indentJSON(encoded); err != nil {
			return err
		}
	}
	verb := "wrapped"
	if !install {
		verb = "restored"
	}
	if dryRun {
		fmt.Fprintf(out, "%-9s statusline would be %s  %s\n", "claude", verb, settingsPath)
		if after != nil {
			fmt.Fprintf(out, "%s\n", after)
		}
		if store != nil {
			fmt.Fprintf(out, "%-9s your status line would be kept in %s:\n%s\n", "claude", storePath, store)
		}
		return nil
	}
	if store != nil {
		if err := writeAtomic(storePath, store, false); err != nil {
			return err
		}
	}
	if after == nil {
		if err := os.Remove(settingsPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	} else if err := writeAtomic(settingsPath, after, exists); err != nil {
		return err
	}
	if !install {
		if err := os.Remove(storePath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	fmt.Fprintf(out, "%-9s statusline %s  %s\n", "claude", verb, settingsPath)
	return nil
}

// indentJSON is a value as this package writes a settings file: two-space indent and
// a final newline.
func indentJSON(compact []byte) ([]byte, error) {
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, compact, "", "  "); err != nil {
		return nil, err
	}
	pretty.WriteByte('\n')
	return pretty.Bytes(), nil
}

// writeAtomic replaces a file through a sibling temporary, keeping its mode.
//
// ⚠ A SYMBOLIC LINK STAYS A LINK. The rename goes onto the file the link points
// to (sys.ResolveLink), in that file's directory, so settings a person links in
// from elsewhere keep being theirs; a dangling link is written through to the
// path it names.
func writeAtomic(path string, data []byte, exists bool) error {
	path, err := sys.ResolveLink(path)
	if err != nil {
		return err
	}
	mode := os.FileMode(0o600)
	if exists {
		if info, err := os.Stat(path); err == nil {
			mode = info.Mode().Perm()
		}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if _, err := temporary.Write(data); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Chmod(mode); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), path)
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

func (o *orderedObject) remove(key string) {
	if _, ok := o.values[key]; !ok {
		return
	}
	delete(o.values, key)
	for i, existing := range o.keys {
		if existing == key {
			o.keys = append(o.keys[:i], o.keys[i+1:]...)
			break
		}
	}
}

func (o *orderedObject) MarshalJSON() ([]byte, error) {
	var buffer bytes.Buffer
	buffer.WriteByte('{')
	for i, key := range o.keys {
		if i > 0 {
			buffer.WriteByte(',')
		}
		name, err := json.Marshal(key)
		if err != nil {
			return nil, err
		}
		buffer.Write(name)
		buffer.WriteByte(':')
		if err := json.Compact(&buffer, o.values[key]); err != nil {
			return nil, err
		}
	}
	buffer.WriteByte('}')
	return buffer.Bytes(), nil
}

func jsString(value string) string {
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

// opencodePlugin reports opencode's state to the agent. It runs inside
// opencode (1.19.6, checked 2026-12-09), which loads a V1 plugin object from
// 1.18.29 on and sends `session.status` (busy/idle/retry), `permission.asked`,
// `permission.replied` and `session.idle`; `chat.params` carries the model.
func opencodePlugin(executable string) string {
	return opencodePluginMarker + `
// It tells the pdmux agent on this host what this opencode session is doing.
import { spawn } from "node:child_process";

const AGENT = ` + jsString(executable) + `;

export const PdmuxActivity = async () => {
  let last = "";
  let model = "";
  const report = (event, state) => {
    if (state === last) return;
    last = state;
    try {
      const child = spawn(AGENT, ["hook", "opencode"], { stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", () => {});
      child.stdin.end(JSON.stringify({ event, state, model }));
    } catch {}
  };
  report("plugin.init", "idle");
  return {
    event: async ({ event }) => {
      switch (event.type) {
        case "session.status": {
          const status = event.properties && event.properties.status && event.properties.status.type;
          if (status === "busy" || status === "retry") report(event.type, "busy");
          else if (status === "idle") report(event.type, "idle");
          break;
        }
        case "permission.asked":
          report(event.type, "waiting");
          break;
        case "permission.replied":
          report(event.type, "busy");
          break;
        case "session.idle":
          report(event.type, "idle");
          break;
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
