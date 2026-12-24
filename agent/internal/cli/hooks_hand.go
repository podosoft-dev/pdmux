package cli

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/semver"
)

// handHooks is the part of `hooks install` and `hooks uninstall` about what the agent also
// does by itself: its own folder for Claude Code, opencode's plugin, and the account's
// switch. A person ran the command, so it may put back what was removed, and it says what
// it did instead of keeping a reason.
type handHooks struct {
	reporter *HookReporter
	dryRun   bool
	out      io.Writer
}

func newHandHooks(deps Deps, getenv func(string) string, dryRun bool) *handHooks {
	// The agent whose config file is here is the one that keeps the folder up to date.
	writer := ""
	for _, path := range []string{getenv(config.EnvConfig), config.UserConfigPath(deps.Home), config.SystemConfigPath} {
		if _, err := os.Lstat(path); path != "" && err == nil {
			writer = path
			break
		}
	}
	return &handHooks{dryRun: dryRun, out: deps.Stdout, reporter: &HookReporter{
		Executable: deps.Executable, Home: deps.Home, Getenv: getenv, ConfigPath: writer, Version: AgentVersion,
		beforeSwap: deps.BeforeSettingsSwap,
	}}
}

func (h *handHooks) say(provider, text, path string) {
	fmt.Fprintf(h.out, "%-9s %s  %s\n", provider, text, path)
}

// claudeTakesFolder is whether this Claude Code reads the agent's own folder. One that is
// older, that did not say, or whose `skills` is a link to somewhere else gets its hooks in
// settings.json, as before.
func claudeTakesFolder(root, version string) bool {
	order, ok := semver.CompareStrings(version, hookFolderSince)
	return autoHooks && ok && order >= 0 && !isLink(hookParent("claude", root))
}

// switchOn records that the account wants provider's hooks again, whatever was switched
// off or removed before. Others switched off stay off.
func (h *handHooks) switchOn(provider string, all bool) error {
	return h.ledger(func(ledger *hookLedger) {
		switch {
		case all:
			ledger.Off = nil
		case ledger.off("") && ledger.Mode != "on":
			ledger.Off = without(hookProviders, provider)
		default:
			ledger.Off = without(ledger.Off, provider)
		}
		ledger.Mode, ledger.Why = "", ""
		for _, root := range h.reporter.roots(provider)[:1] {
			place := ledger.place(provider, root)
			place.Removed, place.Again, place.Out = false, 0, nil
		}
	})
}

// switchOff records that the account wants none, before anything is taken out: a running
// agent reads it and does not put them back.
func (h *handHooks) switchOff(provider string, all bool, why string) error {
	return h.ledger(func(ledger *hookLedger) {
		if all {
			if !ledger.off("") {
				ledger.Why = why
			}
			ledger.Mode, ledger.Off = "off", nil
		} else if !ledger.off(provider) {
			ledger.Off = append(ledger.Off, provider)
		}
	})
}

func (h *handHooks) ledger(change func(*hookLedger)) error {
	if h.dryRun || !autoHooks {
		return nil
	}
	if ledger, err := readLedger(h.reporter.Home); err == nil {
		was := ledger.text()
		if change(ledger); ledger.text() == was {
			return nil // nothing to record, so no file appears for it
		}
	}
	return changeLedger(h.reporter.Home, func(ledger *hookLedger) error { change(ledger); return nil })
}

// installFolder writes the agent's own folder for Claude Code, for the events the person's
// settings do not already call pdmux for.
func (h *handHooks) installFolder(root, version string) error {
	path := hookTarget("claude", root)
	settings := readClaudeSettings(filepath.Join(root, "settings.json"))
	if settings.err != nil {
		return fmt.Errorf("settings.json cannot be read, so hooks in both places could run twice: %w", settings.err)
	}
	folder, err := readClaudeFolder(path)
	switch {
	case err != nil:
		return err
	case isLink(path) || folder.there && !folder.ours:
		return fmt.Errorf("%s is there and was not written by pdmux-agent; leaving it", path)
	case folder.edited:
		return fmt.Errorf("%s was changed by hand; leaving it. Delete that folder and run this again", path)
	case folder.marker.Content > hookContent:
		h.say("claude", "unchanged (written by a newer pdmux-agent)", path)
		return nil
	}
	installable, _ := installableEvents("claude", version)
	plan := hookPlan{folder: folder, events: minus(installable, settings.own), binaries: []string{h.reporter.Executable}}
	switch {
	case len(plan.events) == 0 && !folder.there:
		return nil
	case len(plan.events) == 0:
		plan.remove = true
	case folder.there && sameSet(plan.events, folder.events) && slices.Equal(plan.binaries, folder.binaries) && !folder.unfinished && folder.marker.Content == hookContent:
		h.say("claude", "unchanged", path)
	default:
		plan.write = true
	}
	if h.dryRun {
		if plan.write {
			h.say("claude", "would be installed", path)
			fmt.Fprintf(h.out, "%s\n", folderFiles(plan.events, plan.binaries)[folderHooks])
		} else if plan.remove {
			h.say("claude", "would be removed (your settings have them all)", path)
		}
		return nil
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	err = changeLedger(h.reporter.Home, func(ledger *hookLedger) error {
		place := ledger.place("claude", root)
		plan.place = *place
		plan.place.Own, plan.place.Rest, plan.place.Told = settings.own, "", true
		if len(settings.own) > 0 {
			plan.place.Rest = settings.rest
		}
		if err := h.reporter.apply("claude", root, &plan); err != nil {
			return err
		}
		if plan.place.By = "person"; plan.remove {
			plan.place.By, plan.place.WrittenAt, plan.place.Parent = "", 0, 0
		} else if plan.place.WrittenAt == 0 {
			plan.place.WrittenAt, plan.place.Parent = time.Now().Unix(), inodeOf(hookParent("claude", root))
		}
		*place = plan.place
		return nil
	})
	if err == nil && plan.write {
		h.say("claude", "installed", path)
		if settings.pluginOff || settings.allOff {
			h.say("claude", "but your settings.json switches it off (enabledPlugins or disableAllHooks)", path)
		}
	} else if err == nil && plan.remove {
		h.say("claude", "removed (your settings have them all)", path)
	}
	return err
}

// settingsHold is after settings.json got every event: the folder would run them twice.
func (h *handHooks) settingsHold(root string) error {
	if !h.reporter.untouched("claude", root, ledgerPlace{}) {
		return nil
	}
	return h.takeOut("claude", root)
}

// remember records a plugin the command wrote for opencode, so that taking it out by hand
// later is understood.
func (h *handHooks) remember(root string) error {
	return h.ledger(func(ledger *hookLedger) {
		place := ledger.place("opencode", root)
		if file := readOpencode(hookTarget("opencode", root), *place); file.ours && !file.edited {
			place.WrittenAt, place.By, place.Told = time.Now().Unix(), "person", true
			place.Parent, place.Content, place.Sum = inodeOf(hookParent("opencode", root)), opencodeContent, file.sum
		}
	})
}

// takeOut removes the agent's own hooks from one folder, unless a person changed them.
func (h *handHooks) takeOut(provider, root string) error {
	path := hookTarget(provider, root)
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if h.dryRun {
		h.say(provider, "would be removed", path)
		return nil
	}
	return changeLedger(h.reporter.Home, func(ledger *hookLedger) error {
		place := ledger.place(provider, root)
		if isLink(hookParent(provider, root)) || isLink(path) || !h.reporter.untouched(provider, root, *place) {
			h.say(provider, "left as it is: not as pdmux-agent wrote it. Delete it yourself if you do not want it", path)
			return nil
		}
		plan := hookPlan{remove: true, place: ledgerPlace{Made: place.Made, Told: place.Told}}
		if err := h.reporter.apply(provider, root, &plan); err != nil {
			return err
		}
		*place = plan.place
		h.say(provider, "removed", path)
		return nil
	})
}

// install is `hooks install` for one program of the account.
func (h *handHooks) install(editor *settingsEditor, file hookFile, version string) error {
	if h == nil {
		return nil
	}
	executable := h.reporter.Executable
	if file.provider == "claude" && claudeTakesFolder(file.root, version) {
		// Entries an earlier install put in settings.json stay there and are brought up to
		// date; every other event goes in the agent's folder.
		settings := readClaudeSettings(file.path)
		if settings.err != nil {
			return settings.err
		}
		if len(settings.own) > 0 {
			kept := file
			kept.events = minus(settings.own, minus(settings.own, file.events))
			if err := applyHooks(editor, kept, executable, true, h.dryRun, h.out); err != nil {
				return err
			}
		}
		return h.installFolder(file.root, version)
	}
	if file.provider == "opencode" {
		if was := readOpencode(file.path, h.known("opencode", file.root)); was.edited {
			return errors.New("it was changed by hand; leaving it. Delete that file and run this again")
		}
	}
	if err := applyHooks(editor, file, executable, true, h.dryRun, h.out); err != nil || h.dryRun {
		return err
	}
	switch file.provider {
	case "claude":
		return h.settingsHold(file.root)
	case "opencode":
		return h.remember(file.root)
	}
	return nil
}

// uninstall is `hooks uninstall` for one program of the account. withAgent leaves a plugin
// that is not the agent's without failing: it does not stand in the way of the rest.
func (h *handHooks) uninstall(editor *settingsEditor, file hookFile, withAgent bool) error {
	if file.provider == "opencode" {
		was := readOpencode(file.path, h.known("opencode", file.root))
		if was.there && !was.ours && !withAgent {
			return errors.New("a plugin of that name exists and was not written by pdmux-agent; leaving it")
		}
		if !was.there {
			h.say(file.provider, "unchanged", file.path)
		}
	} else if err := applyHooks(editor, file, h.reporter.Executable, false, h.dryRun, h.out); err != nil {
		return err
	}
	if file.provider == "codex" {
		return nil
	}
	for _, root := range h.reporter.roots(file.provider) {
		if err := h.takeOut(file.provider, root); err != nil {
			return err
		}
	}
	// What the ledger remembers of the person's own entries ends with them.
	return h.ledger(func(ledger *hookLedger) {
		place := ledger.place(file.provider, file.root)
		place.Own, place.Rest = nil, ""
	})
}

func (h *handHooks) known(provider, root string) ledgerPlace {
	if ledger, err := readLedger(h.reporter.Home); err == nil {
		return *ledger.place(provider, root)
	}
	return ledgerPlace{}
}
