package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
)

// hookLedger is what this account's agents remember about the hooks they add by
// themselves: whether the account switched them off, and what was put where, which is the
// only way to tell "never installed" from "a person took it out".
//
// It is `hooks.json` beside the per-user agent.json, for its owner alone. It is not in a
// cache folder: one that is cleared would put back what a person removed.
type hookLedger struct {
	// Mode "off" is the account's switch. A person may write the file before the first
	// install; anything but "on", "off" or nothing counts as off.
	Mode string `json:"mode,omitempty"`
	// Why is ledgerUninstalled when `pdmux-agent uninstall` switched it off: installing
	// the agent again switches it back on.
	Why string `json:"why,omitempty"`
	// Off are the programs `hooks uninstall --provider` switched off.
	Off []string `json:"off,omitempty"`
	// Places are keyed by provider and folder (placeKey).
	Places map[string]*ledgerPlace `json:"places,omitempty"`
}

const ledgerUninstalled = "agent-uninstalled"

// ledgerPlace is one folder of one program.
type ledgerPlace struct {
	// WrittenAt is when the agent's hooks were last put or changed there (Unix seconds),
	// 0 when they are not.
	WrittenAt int64 `json:"writtenAt,omitempty"`
	// By is "person" when `hooks install` put them there.
	By string `json:"by,omitempty"`
	// Parent is the inode of the folder they are in (`skills/`, `plugins/`), and Made
	// whether the agent made that folder.
	Parent uint64 `json:"parent,omitempty"`
	Made   bool   `json:"made,omitempty"`
	// Content and Sum are the number and the sha256 of a single file (opencode's).
	Content int    `json:"content,omitempty"`
	Sum     string `json:"sum,omitempty"`
	// Again counts the times they were put back after a tool swept them away.
	Again int `json:"again,omitempty"`
	// Removed is that a person took them out. Only `hooks install` clears it.
	Removed bool `json:"removed,omitempty"`
	// Own are the events a person's own settings file called pdmux for, and Rest the
	// sha256 of everything else in it, when it was last read.
	Own  []string `json:"own,omitempty"`
	Rest string   `json:"rest,omitempty"`
	// Out are the agents (their config files) that took the hooks out because they were
	// told not to have any. Each does so once: hooks that came back belong to another
	// agent of this account, and two agents must not undo each other for ever.
	Out []string `json:"out,omitempty"`
	// Told is that the one line about the install was shown in Claude Code.
	Told bool `json:"told,omitempty"`
}

var (
	errLedgerBusy = errors.New("another pdmux-agent is changing the hooks")
	errLedgerLink = errors.New("the hooks ledger is a link, so it is not written")
)

func hookLedgerPath(home string) string {
	return filepath.Join(filepath.Dir(config.UserConfigPath(home)), "hooks.json")
}

func placeKey(provider, root string) string { return provider + " " + root }

// readLedger reads the account's ledger. No file is an empty one; one that cannot be read
// is an error, because it may say "off".
func readLedger(home string) (*hookLedger, error) {
	ledger := &hookLedger{}
	data, err := readSettings(hookLedgerPath(home))
	if errors.Is(err, os.ErrNotExist) {
		return ledger, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, ledger); err != nil {
		return nil, fmt.Errorf("%s: %w", hookLedgerPath(home), err)
	}
	return ledger, nil
}

// off is whether the account switched hooks off for provider.
func (l *hookLedger) off(provider string) bool {
	return l.Mode != "" && l.Mode != "on" || slices.Contains(l.Off, provider)
}

// place is the entry for one folder, made when there is none.
func (l *hookLedger) place(provider, root string) *ledgerPlace {
	key := placeKey(provider, root)
	if l.Places == nil {
		l.Places = map[string]*ledgerPlace{}
	}
	if l.Places[key] == nil {
		l.Places[key] = &ledgerPlace{}
	}
	return l.Places[key]
}

// text is the ledger as it is written, without the places that say nothing.
func (l *hookLedger) text() string {
	for key, place := range l.Places {
		if string(compactJSON(place)) == "{}" {
			delete(l.Places, key)
		}
	}
	return string(compactJSON(l))
}

// changeLedger runs change on the ledger as it is on disk, alone among this account's
// agents, and writes it when something differs. The lock is held for all of change, which
// is where the hooks themselves are written.
func changeLedger(home string, change func(*hookLedger) error) error {
	return changeLedgerWithin(home, 2*time.Second, change)
}

func changeLedgerWithin(home string, wait time.Duration, change func(*hookLedger) error) error {
	path := hookLedgerPath(home)
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return errLedgerLink
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	unlock, err := lockLedger(filepath.Join(filepath.Dir(path), "hooks.lock"), wait)
	if err != nil {
		return err
	}
	defer unlock()
	ledger, err := readLedger(home)
	if err != nil {
		return err
	}
	before := ledger.text()
	changeErr := change(ledger)
	// What was done is recorded also when a later step failed.
	if ledger.text() != before {
		temporary, err := writeSibling(path, prettyJSON(ledger), nil)
		if err == nil {
			err = os.Rename(temporary, path)
			_ = os.Remove(temporary)
		}
		if changeErr == nil {
			changeErr = err
		}
	}
	return changeErr
}
