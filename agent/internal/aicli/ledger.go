package aicli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// version is one folder with one version of a CLI.
type version struct {
	Folder  string `json:"folder"`
	Version string `json:"version"`
	// Digest is that of the file it came from.
	Digest   string                 `json:"digest"`
	Entry    string                 `json:"entry"`
	Launcher protocol.AiCliLauncher `json:"launcher"`
	// Left is when another took its place.
	Left time.Time `json:"left,omitzero"`
}

// installed is what is there of one CLI.
type installed struct {
	// Revision is the list's name for Current, or for the last one while it is taken away.
	Revision string `json:"revision"`
	// Current is what the launcher starts; nil while the CLI is taken away.
	Current *version `json:"current,omitempty"`
	// Older are those before it, the latest first. The first is kept for a while.
	Older []*version `json:"older,omitempty"`
}

// ledger is what this agent put there. ⚠ WRITTEN BEFORE THE LAUNCHER AND AFTER THE FOLDER: a
// folder that is not in it is of an install that ended in the middle, and goes.
type ledger struct {
	Programs map[string]*installed `json:"programs"`
}

func (k *Keeper) ledgerPath() string { return filepath.Join(k.options.Dir, "installed.json") }

// readLedger takes over what an earlier process wrote. An entry the table does not know is
// left out, and its folder goes with it.
func (k *Keeper) readLedger() ledger {
	out := ledger{Programs: map[string]*installed{}}
	raw, err := os.ReadFile(k.ledgerPath())
	if err != nil || !isFolder(k.options.Dir) {
		return out
	}
	var read ledger
	if json.Unmarshal(raw, &read) != nil {
		return out
	}
	for id, one := range read.Programs {
		if _, ok := table[id]; !ok || one == nil {
			continue
		}
		kept := &installed{Revision: one.Revision}
		if usable(one.Current) {
			kept.Current = one.Current
		}
		for _, older := range one.Older {
			if usable(older) {
				kept.Older = append(kept.Older, older)
			}
		}
		out.Programs[id] = kept
	}
	return out
}

func usable(one *version) bool {
	return one != nil && versionShape.MatchString(one.Version) && entryAllowed(one.Entry) && entryAllowed(one.Folder) && filepath.Base(one.Folder) == one.Folder &&
		!slices.ContainsFunc(one.Launcher.Env, func(variable protocol.AiCliVariable) bool { return variable.Value == nil })
}

func (k *Keeper) writeLedger() error {
	raw, err := json.MarshalIndent(k.ledger, "", "  ")
	if err != nil {
		return err
	}
	if err := k.makeFolder(""); err != nil {
		return err
	}
	return replaceFile(k.ledgerPath(), string(raw)+"\n", 0o600)
}
