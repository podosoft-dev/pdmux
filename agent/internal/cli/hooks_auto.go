package cli

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/semver"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// Why the agent did not install or repair a program's hooks, as the report says it
// (HookProgram.Reason, docs/AUTOMATION.md). Codes only: never a path or a text.
const (
	// reasonPending: nothing stands in the way, and the agent does it by itself. It has not
	// looked yet, or the program has not run for this account or not said its version.
	reasonPending       = "pending"
	reasonOffHost       = "off-host"
	reasonOffAccount    = "off-account"
	reasonOffOrg        = "off-org"
	reasonRemoved       = "removed"
	reasonEdited        = "edited"
	reasonDisabled      = "disabled"
	reasonHooksDisabled = "hooks-disabled"
	reasonSymlink       = "symlink"
	reasonReadOnly      = "read-only"
	reasonUnparseable   = "unparseable"
	reasonManaged       = "managed"
	reasonUnsafe        = "unsafe"
	reasonTaken         = "taken"
	reasonOldCLI        = "old-cli"
	reasonNeedsTrust    = "needs-trust"
	reasonFailed        = "failed"
)

// opencodeSince is the first opencode that loads the plugin as it is written.
const opencodeSince = "1.18.29"

// Install puts the hooks of Claude Code and opencode in place, brings the agent's own up
// to date, or takes them out when they are switched off. It runs when the agent starts,
// when a look at the installed programs finished and when one of the files changed; run
// again with nothing new, it writes nothing. serverOff is the organization's switch, which
// can only ever turn this off.
//
// ⚠ IN DOUBT IT WRITES NOTHING AND KEEPS THE REASON for the report (Look). Nobody is asked
// before it writes, so it opens no file of the person's for writing, and Codex's hooks and
// Claude's status line, which would stop or change what a person sees, stay a command a
// person runs.
func (r *HookReporter) Install(ctx context.Context, programs *protocol.AiPrograms, serverOff bool) {
	reasons := map[string]string{}
	versions := programVersions(programs)
	if autoHooks && r.Executable != "" && r.Home != "" {
		r.installedAgain()
		for _, provider := range []string{"claude", "opencode"} {
			if ctx.Err() != nil {
				return
			}
			reasons[provider] = r.keep(provider, versions[provider], serverOff)
		}
		if _, here := versions["codex"]; here {
			if reasons["codex"] = r.switchedOff("codex", serverOff); reasons["codex"] == "" {
				reasons["codex"] = reasonNeedsTrust
			}
		}
	}
	r.mu.Lock()
	r.reasons = reasons
	r.mu.Unlock()
}

// installedAgain switches the hooks back on after `pdmux-agent uninstall` switched them off:
// an agent that starts with a config was installed since. Once per process, because the
// agent that was running while it was uninstalled must not put them back.
func (r *HookReporter) installedAgain() {
	if r.started || r.Off {
		return
	}
	r.started = true
	if ledger, err := readLedger(r.Home); err != nil || ledger.Why != ledgerUninstalled {
		return
	}
	_ = changeLedger(r.Home, func(ledger *hookLedger) error {
		if ledger.Why == ledgerUninstalled {
			ledger.Mode, ledger.Why = "", ""
		}
		return nil
	})
}

// programVersions is each installed program's version, "" when it did not say.
func programVersions(programs *protocol.AiPrograms) map[string]string {
	versions := map[string]string{}
	if programs != nil {
		for _, program := range programs.Programs {
			versions[program.ID] = ""
			if program.Version != nil {
				versions[program.ID] = *program.Version
			}
		}
	}
	return versions
}

// switchedOff is whose switch is off, "" when none is. All of them have to be on.
func (r *HookReporter) switchedOff(provider string, serverOff bool) string {
	if r.Off {
		return reasonOffHost
	}
	ledger, err := readLedger(r.Home)
	switch {
	case err != nil:
		// It may say "off", so it counts as saying so.
		r.warn("Cannot read the hooks ledger, so no hook is installed", provider, err)
		return reasonFailed
	case ledger.off(provider):
		return reasonOffAccount
	case serverOff:
		return reasonOffOrg
	}
	return ""
}

// keep handles one program in every folder the agent looks after, and returns the reason
// for the one the report is about.
func (r *HookReporter) keep(provider, version string, serverOff bool) string {
	off := r.switchedOff(provider, serverOff)
	if off == reasonFailed {
		return off
	}
	first := ""
	for i, root := range r.roots(provider) {
		reason := r.keepAt(provider, root, version, off)
		if i == 0 {
			first = reason
		}
	}
	return first
}

// roots are the program's folders: the one the service's environment names, the usual one,
// and those `hooks install` was run for.
func (r *HookReporter) roots(provider string) []string {
	roots := []string{hookFileFor(provider, "", r.Home, r.getenv).root}
	add := func(root string) {
		if !slices.Contains(roots, root) {
			roots = append(roots, root)
		}
	}
	add(hookFileFor(provider, "", r.Home, func(string) string { return "" }).root)
	if ledger, err := readLedger(r.Home); err == nil {
		var known []string
		for key := range ledger.Places {
			if root, ok := strings.CutPrefix(key, provider+" "); ok {
				known = append(known, root)
			}
		}
		slices.Sort(known)
		for _, root := range known {
			add(root)
		}
	}
	return roots
}

// hookPlan is what to do at one place. The zero value does nothing.
type hookPlan struct {
	reason string
	write  bool
	remove bool
	// events and binaries are what to write.
	events, binaries []string
	folder           claudeFolder
	// place is the ledger's entry afterwards.
	place ledgerPlace
}

// keepAt decides once without a lock, which is all there is to do on almost every look,
// and again with it before anything is written.
func (r *HookReporter) keepAt(provider, root, version, off string) string {
	ledger, err := readLedger(r.Home)
	if err != nil {
		return reasonFailed
	}
	was := *ledger.place(provider, root)
	plan := r.plan(provider, root, version, off, was)
	if !plan.write && !plan.remove && string(compactJSON(plan.place)) == string(compactJSON(was)) {
		return plan.reason
	}
	err = changeLedger(r.Home, func(ledger *hookLedger) error {
		if off == "" && ledger.off(provider) {
			plan = hookPlan{reason: reasonOffAccount}
			return nil
		}
		place := ledger.place(provider, root)
		plan = r.plan(provider, root, version, off, *place)
		if err := r.apply(provider, root, &plan); err != nil {
			return err
		}
		*place = plan.place
		return nil
	})
	switch {
	case err == nil:
		if plan.write || plan.remove {
			done := "installed"
			if plan.remove {
				done = "removed"
			}
			r.info("Hooks "+done, log.F("program", provider), log.F("events", len(plan.events)), log.F("reason", plan.reason))
		}
		return plan.reason
	case errors.Is(err, errLedgerBusy):
		if plan.reason == "" {
			return reasonPending // the next look does it
		}
		return plan.reason
	case errors.Is(err, errLedgerLink):
		return reasonSymlink
	case errors.Is(err, fs.ErrPermission), errors.Is(err, syscall.EROFS):
		return reasonReadOnly
	}
	r.warn("Could not change the hooks", provider, err)
	return reasonFailed
}

func (r *HookReporter) info(message string, fields ...log.Field) {
	if r.Logger != nil {
		r.Logger.Info(message, fields...)
	}
}

func (r *HookReporter) warn(message, provider string, err error) {
	if r.Logger != nil {
		r.Logger.Warn(message, log.F("program", provider), log.F("error", err))
	}
}

func (r *HookReporter) plan(provider, root, version, off string, place ledgerPlace) hookPlan {
	if off != "" {
		return r.planOff(provider, root, off, place)
	}
	place.Out = without(place.Out, r.writer())
	if provider == "opencode" {
		return r.planOpencode(root, version, place)
	}
	return r.planClaude(root, version, place)
}

func without(list []string, item string) []string {
	var out []string
	for _, each := range list {
		if each != item {
			out = append(out, each)
		}
	}
	return out
}

// planOff takes the agent's own hooks out, once per agent (ledgerPlace.Out), when they are
// still as the agent wrote them. Hooks of another agent of the account that is still set up
// here stay as they are, and so does the ledger, unless the account switched them off: that
// agent may have them on, and would only put them back.
func (r *HookReporter) planOff(provider, root, off string, place ledgerPlace) hookPlan {
	plan := hookPlan{reason: off, place: place}
	if off != reasonOffAccount && slices.Contains(place.Out, r.writer()) || isLink(root) || isLink(hookParent(provider, root)) {
		return plan
	}
	if off != reasonOffAccount && r.othersHooks(provider, root) {
		return plan
	}
	if !r.untouched(provider, root, place) || place.By == "person" && off != reasonOffAccount {
		return plan
	}
	plan.remove = true
	plan.place = ledgerPlace{Out: place.Out, Own: place.Own, Rest: place.Rest, Told: place.Told, Made: place.Made}
	if off != reasonOffAccount {
		plan.place.Out = append(slices.Clone(place.Out), r.writer())
	}
	return plan
}

// othersHooks is whether the hooks at root are another agent's that is still set up here:
// a Claude Code folder another agent wrote last whose config file is there (mayRaise), or an
// opencode plugin, which keeps no writer, that calls another agent's file that is there.
func (r *HookReporter) othersHooks(provider, root string) bool {
	path := hookTarget(provider, root)
	if provider == "opencode" {
		file := readOpencode(path, ledgerPlace{})
		return file.ours && slices.ContainsFunc(file.binaries, func(binary string) bool {
			return binary != r.Executable && isProgram(binary)
		})
	}
	folder, err := readClaudeFolder(path)
	return err == nil && folder.ours && !r.mayRaise(folder.marker.Writer)
}

// untouched is whether hooks of the agent are there and nobody changed them since.
func (r *HookReporter) untouched(provider, root string, place ledgerPlace) bool {
	if provider == "opencode" {
		file := readOpencode(hookTarget(provider, root), place)
		return file.ours && !file.edited && !file.newer
	}
	folder, err := readClaudeFolder(hookTarget(provider, root))
	return err == nil && folder.ours && !folder.edited && folder.marker.Content <= hookContent
}

// hookParent is the folder the program reads extensions from, hookTarget what is the
// agent's in it.
func hookParent(provider, root string) string {
	if provider == "opencode" {
		return filepath.Join(root, "plugins")
	}
	return filepath.Join(root, "skills")
}

func hookTarget(provider, root string) string {
	if provider == "opencode" {
		return filepath.Join(hookParent(provider, root), "pdmux-activity.js")
	}
	return filepath.Join(hookParent(provider, root), hookFolderName)
}

func isLink(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.Mode()&fs.ModeSymlink != 0
}

func (r *HookReporter) planClaude(root, version string, place ledgerPlace) hookPlan {
	stay := func(reason string) hookPlan { return hookPlan{reason: reason, place: place} }
	if _, err := os.Lstat(root); err != nil || version == "" {
		// Claude Code has not run for this account, or did not say which version it is:
		// its folder is not ours to make, and its events cannot be chosen. Later, then.
		return stay(reasonPending)
	}
	if place.Removed {
		return stay(reasonRemoved)
	}
	if order, ok := semver.CompareStrings(version, hookFolderSince); !ok || order < 0 {
		return stay(reasonOldCLI)
	}
	parent, path := hookParent("claude", root), hookTarget("claude", root)
	if isLink(root) || isLink(parent) || isLink(path) {
		return stay(reasonSymlink)
	}
	settings := readClaudeSettings(filepath.Join(root, "settings.json"))
	switch {
	case settings.err != nil:
		return stay(reasonUnparseable)
	case r.managedBlocks():
		return stay(reasonManaged)
	case settings.allOff:
		return stay(reasonHooksDisabled)
	case settings.pluginOff:
		return stay(reasonDisabled)
	}
	folder, err := readClaudeFolder(path)
	switch {
	case err != nil:
		return stay(reasonFailed)
	case folder.there && !folder.ours:
		return stay(reasonTaken)
	case folder.edited:
		return stay(reasonEdited)
	case folder.marker.Content > hookContent:
		return stay("")
	}
	plan := hookPlan{place: place, folder: folder}
	// Hooks that were there and are gone: did a person take them out, or did a tool put
	// the whole file or folder back without them?
	swept, gone := false, false
	if lost := minus(place.Own, settings.own); len(lost) > 0 {
		gone, swept = settings.rest == place.Rest, true
	}
	if place.WrittenAt > 0 && !folder.there {
		gone, swept = gone || sameParent(parent, place), true
	}
	if gone || swept && place.Again > 0 {
		plan.reason, plan.remove = reasonRemoved, folder.there
		plan.place = ledgerPlace{Removed: true, Made: place.Made && folder.there, Told: place.Told, Out: place.Out}
		return plan
	}
	if swept {
		plan.place.Again++
		plan.place.WrittenAt = 0
	}
	plan.place.Own, plan.place.Rest = settings.own, ""
	if len(settings.own) > 0 {
		plan.place.Rest = settings.rest
	}
	installable, _ := installableEvents("claude", version)
	wanted := minus(installable, settings.live)
	plan.events, plan.binaries = wanted, []string{r.Executable}
	if folder.there {
		plan.events = nil
		raise := r.mayRaise(folder.marker.Writer)
		for _, event := range wanted {
			if raise || slices.Contains(folder.events, event) {
				plan.events = append(plan.events, event)
			}
		}
		binaries, ok := r.binaries(folder.binaries)
		if !ok {
			plan.reason = reasonFailed
			return plan
		}
		plan.binaries = binaries
	}
	if len(plan.events) == 0 {
		// The person's own settings call pdmux for every event: twice would be one too many.
		if plan.remove = folder.there; plan.remove {
			plan.place.WrittenAt, plan.place.Parent = 0, 0
		}
		return plan
	}
	if folder.there && sameSet(plan.events, folder.events) && slices.Equal(plan.binaries, folder.binaries) &&
		folder.marker.Content == hookContent && !folder.unfinished {
		if place.WrittenAt == 0 {
			plan.place.WrittenAt = time.Now().Unix()
		}
		plan.place.Parent = inodeOf(parent)
		return plan
	}
	return r.writable(plan, root, parent)
}

// writable lets the plan write, or says why the place or this binary is not fit for it.
func (r *HookReporter) writable(plan hookPlan, root, parent string) hookPlan {
	kept := plan.place
	kept.Again = min(kept.Again, 1)
	refuse := func(reason string) hookPlan { return hookPlan{reason: reason, place: kept} }
	folders := []string{root}
	if info, err := os.Stat(parent); err == nil {
		if !info.IsDir() {
			return refuse(reasonFailed)
		}
		folders = append(folders, parent)
	}
	if strings.ContainsFunc(r.Executable, func(c rune) bool { return c < ' ' }) {
		return refuse(reasonFailed)
	}
	for _, path := range append(slices.Clone(folders), r.Executable) {
		// What others can change, every session of this person would then run.
		if !onlyOursToChange(path) {
			return refuse(reasonUnsafe)
		}
	}
	for _, folder := range folders {
		if !mayWrite(folder) {
			return refuse(reasonReadOnly)
		}
	}
	plan.write = true
	return plan
}

// mayRaise is whether this agent may add events to a folder writer wrote last: its own, or
// one whose agent is no longer configured on this host.
func (r *HookReporter) mayRaise(writer string) bool {
	if writer == r.writer() {
		return true
	}
	_, err := os.Lstat(writer)
	return errors.Is(err, os.ErrNotExist)
}

// writer names this agent among the account's: its config file, which an update and a
// moved binary leave as it is.
func (r *HookReporter) writer() string {
	if r.ConfigPath != "" {
		return r.ConfigPath
	}
	return r.Executable
}

// binaries are the agent files a hook should try: as they are when one of them is here,
// whichever agent's it is, else with this one added. ok is false when there is no room.
func (r *HookReporter) binaries(now []string) (list []string, ok bool) {
	if slices.ContainsFunc(now, isProgram) {
		return now, true
	}
	if len(now) >= hookMaxBinaries {
		return now, false
	}
	return append(slices.Clone(now), r.Executable), true
}

func isProgram(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && sys.IsProgram(path)
}

func sameParent(parent string, place ledgerPlace) bool {
	inode := inodeOf(parent)
	return inode != 0 && inode == place.Parent
}

func minus(list, less []string) []string {
	var out []string
	for _, item := range list {
		if !slices.Contains(less, item) {
			out = append(out, item)
		}
	}
	return out
}

func sameSet(a, b []string) bool { return len(minus(a, b)) == 0 && len(minus(b, a)) == 0 }

// apply does what plan says, and completes plan.place with what it did.
func (r *HookReporter) apply(provider, root string, plan *hookPlan) error {
	parent, target := hookParent(provider, root), hookTarget(provider, root)
	stage := filepath.Join(root, folderStaging)
	if plan.remove {
		var err error
		if provider == "opencode" {
			err = os.Remove(target)
		} else {
			err = removeClaudeFolder(target, stage)
		}
		if err != nil {
			return err
		}
		if plan.place.Made {
			_ = os.Remove(parent) // only when it is empty
			plan.place.Made = false
		}
		return nil
	}
	if !plan.write {
		return nil
	}
	if _, err := os.Lstat(parent); errors.Is(err, os.ErrNotExist) {
		if err := os.Mkdir(parent, 0o700); err != nil {
			return err
		}
		plan.place.Made = true
	}
	var err error
	if provider == "opencode" {
		err = r.writeOpencode(target, stage, plan)
	} else {
		err = writeClaudeFolder(target, stage, plan.folder, plan.events, plan.binaries, r.writer(), r.Version, r.beforeSwap)
	}
	if err != nil {
		return err
	}
	plan.place.WrittenAt, plan.place.Parent = time.Now().Unix(), inodeOf(parent)
	return nil
}

// managedFolders are where an administrator's Claude Code settings are.
func managedFolders() []string {
	if runtime.GOOS == "darwin" {
		return []string{"/Library/Application Support/ClaudeCode"}
	}
	return []string{"/etc/claude-code"}
}

func (r *HookReporter) managed() []string {
	if r.Managed != nil {
		return r.Managed
	}
	return managedFolders()
}

// managedBlocks is whether an administrator's settings keep the agent's hooks from
// running. A file that is there and cannot be read counts as one that does.
func (r *HookReporter) managedBlocks() bool {
	var files []string
	for _, folder := range r.managed() {
		files = append(files, filepath.Join(folder, "managed-settings.json"))
		more, _ := filepath.Glob(filepath.Join(folder, "managed-settings.d", "*.json"))
		files = append(files, more...)
	}
	for _, file := range files {
		data, err := readSettings(file)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		var settings struct {
			ManagedOnly  bool            `json:"allowManagedHooksOnly"`
			AllOff       bool            `json:"disableAllHooks"`
			PluginOnly   any             `json:"strictPluginOnlyCustomization"`
			Marketplaces json.RawMessage `json:"strictKnownMarketplaces"`
			Plugins      map[string]any  `json:"enabledPlugins"`
		}
		if err != nil || json.Unmarshal(data, &settings) != nil {
			return true
		}
		only := settings.PluginOnly != nil && settings.PluginOnly != false
		if list, ok := settings.PluginOnly.([]any); ok {
			only = len(list) > 0
		}
		markets := len(settings.Marketplaces) > 0 && string(settings.Marketplaces) != "null" && !strings.Contains(string(settings.Marketplaces), `"skills-dir"`)
		if settings.ManagedOnly || settings.AllOff || only || markets || settings.Plugins[hookPluginKey] == false {
			return true
		}
	}
	return false
}

// claudeSettings is what a person's settings.json says about hooks.
type claudeSettings struct {
	err error
	// allOff is `disableAllHooks`, pluginOff the agent's folder switched off by name.
	allOff, pluginOff bool
	// own are the events it calls a pdmux-agent for, live those whose agent file is here,
	// and rest the sha256 of everything else in it (the status line apart, which
	// `hooks uninstall` changes too).
	own, live []string
	rest      string
}

func readClaudeSettings(path string) claudeSettings {
	var found claudeSettings
	data, err := readSettings(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		found.err = err
		return found
	}
	text, err := newJSONText(data)
	if err != nil {
		found.err = err
		return found
	}
	var settings struct {
		AllOff  bool           `json:"disableAllHooks"`
		Plugins map[string]any `json:"enabledPlugins"`
	}
	if found.err = json.Unmarshal(text.data, &settings); found.err != nil {
		return found
	}
	found.allOff, found.pluginOff = settings.AllOff, settings.Plugins[hookPluginKey] == false
	hooks, _, err := text.find("hooks")
	if err != nil {
		found.err = err
		return found
	}
	for _, member := range hooks.members {
		live, own := false, false
		for g := range member.value.members {
			list, _, _ := text.find("hooks", member.key, g, "hooks")
			for h := range list.members {
				if entry, ok := entryOf(text, member.key, g, h); ok && ours(entry.Command, "claude") {
					own = true
					live = live || slices.ContainsFunc(quotedPaths(entry.Command), isProgram)
				}
			}
		}
		if own {
			found.own = append(found.own, member.key)
		}
		if live {
			found.live = append(found.live, member.key)
		}
	}
	slices.Sort(found.own)
	slices.Sort(found.live)
	rest, err := mergeHooks(text.data, "claude", "", nil, false)
	if err != nil {
		found.err = err
		return found
	}
	everything := map[string]any{}
	if rest != nil {
		_ = json.Unmarshal(rest, &everything)
	}
	delete(everything, "statusLine")
	found.rest = sumOf(compactJSON(everything))
	return found
}

const opencodeContent = 2

// opencodeFile is what is at the plugin's path.
type opencodeFile struct {
	there, ours, edited bool
	// newer is a file an agent with later content wrote, old one with earlier.
	newer, old bool
	binaries   []string
	sum        string
}

// readOpencode says what is at path. The plugin is one file with no marker beside it: it is
// as the agent wrote it when it is what opencodePlugin makes for the paths in it, or has
// the sum the ledger keeps.
func readOpencode(path string, place ledgerPlace) opencodeFile {
	var file opencodeFile
	if _, err := os.Lstat(path); err != nil {
		return file
	}
	file.there = true
	data, err := readPlain(path)
	if err != nil || !strings.HasPrefix(string(data), opencodePluginMarker) {
		return file
	}
	file.ours, file.sum = true, sumOf(data)
	file.binaries = opencodeBinaries(string(data))
	if len(file.binaries) > 0 && opencodePlugin(file.binaries...) == string(data) {
		return file
	}
	known := file.sum == place.Sum
	file.newer = known && place.Content > opencodeContent
	file.old = known && !file.newer
	file.edited = !known
	return file
}

func (r *HookReporter) planOpencode(root, version string, place ledgerPlace) hookPlan {
	stay := func(reason string) hookPlan { return hookPlan{reason: reason, place: place} }
	if _, err := os.Lstat(root); err != nil || version == "" {
		return stay(reasonPending)
	}
	if place.Removed {
		return stay(reasonRemoved)
	}
	if order, ok := semver.CompareStrings(version, opencodeSince); !ok || order < 0 {
		return stay(reasonOldCLI)
	}
	parent, path := hookParent("opencode", root), hookTarget("opencode", root)
	if isLink(root) || isLink(parent) || isLink(path) {
		return stay(reasonSymlink)
	}
	file := readOpencode(path, place)
	switch {
	case file.there && !file.ours:
		return stay(reasonTaken)
	case file.edited:
		return stay(reasonEdited)
	case file.newer:
		return stay("")
	}
	plan := hookPlan{place: place, binaries: []string{r.Executable}}
	if place.WrittenAt > 0 && !file.there {
		if sameParent(parent, place) || place.Again > 0 {
			return hookPlan{reason: reasonRemoved, place: ledgerPlace{Removed: true, Told: place.Told, Out: place.Out}}
		}
		plan.place.Again++
		plan.place.WrittenAt = 0
	}
	if file.there {
		binaries, ok := r.binaries(file.binaries)
		if !ok {
			return stay(reasonFailed)
		}
		if plan.binaries = binaries; slices.Equal(binaries, file.binaries) && !file.old {
			if place.WrittenAt == 0 {
				// Nobody wrote down who put it there, so a person did.
				plan.place.WrittenAt, plan.place.By = time.Now().Unix(), "person"
			}
			plan.place.Parent, plan.place.Content, plan.place.Sum = inodeOf(parent), opencodeContent, file.sum
			return plan
		}
	}
	return r.writable(plan, root, parent)
}

// writeOpencode puts the plugin in place in one rename, from outside the folder opencode
// reads.
func (r *HookReporter) writeOpencode(path, stage string, plan *hookPlan) error {
	if err := clearStaging(stage); err != nil {
		return err
	}
	data := []byte(opencodePlugin(plan.binaries...))
	if err := os.Mkdir(stage, 0o700); err != nil {
		return err
	}
	defer func() { _ = clearStaging(stage) }()
	// Under a name clearStaging knows, should this be cut off here.
	ready := filepath.Join(stage, folderMarkerName)
	if err := writeNew(ready, data); err != nil {
		return err
	}
	if r.beforeSwap != nil {
		r.beforeSwap(path)
	}
	if err := os.Rename(ready, path); err != nil {
		return err
	}
	plan.place.Content, plan.place.Sum = opencodeContent, sumOf(data)
	return nil
}
