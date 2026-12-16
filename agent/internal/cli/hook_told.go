package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

const (
	hookToldAsk  = time.Second
	hookToldLock = 300 * time.Millisecond
	// noLeaseMessage is how the server says no workflow run holds the session
	// (docs/SESSION-NOTES.md has the neighbouring operations). ⚠ COMPARED AS A WHOLE: any
	// other answer, and none, leave the line for a later session.
	noLeaseMessage = "No workflow run holds a lease on this session."
)

// hookCLIArgs is the arguments of the CLI that ran this hook; a test replaces it.
var hookCLIArgs = func(pid int) []string {
	table, ok := activity.Snapshot()
	if !ok {
		return nil
	}
	return table.Argv(pid)
}

// hookTold is the one line that says what the agent added by itself and how to undo it,
// "" when it is not the moment: shown once per account and folder, in the first session a
// person opens after the install. Claude Code shows a hook's `systemMessage` to the person
// and not to the model (checked with 2.1.348).
//
// A session a workflow run holds is not a person's, and neither is `claude -p`, so both
// are passed over and the next session is asked about.
func hookTold(ctx context.Context, payload []byte, pid int, deps Deps, getenv func(string) string) string {
	var event struct {
		Name   string `json:"hook_event_name"`
		Source string `json:"source"`
	}
	if json.Unmarshal(payload, &event) != nil || event.Name != "SessionStart" || event.Source != "startup" && event.Source != "resume" {
		return ""
	}
	root := hookFileFor("claude", "", deps.Home, getenv).root
	owed := func(ledger *hookLedger) bool {
		place := ledger.Places[placeKey("claude", root)]
		return place != nil && place.WrittenAt > 0 && !place.Told
	}
	ledger, err := readLedger(deps.Home)
	if err != nil || !owed(ledger) {
		return ""
	}
	args := hookCLIArgs(pid)
	if len(args) == 0 || slices.Contains(args, "-p") || slices.Contains(args, "--print") || deps.LocalAsk == nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, hookToldAsk)
	defer cancel()
	answer, err := deps.LocalAsk(ctx, local.SocketPath(deps.Env), local.Request{Op: "grantCheck", GrantCheck: &protocol.LocalGrantCheck{Grant: "notice"}})
	if err != nil || answer.Code != local.CodeOK || answer.GrantCheck == nil || answer.Message != noLeaseMessage {
		return ""
	}
	first := false
	err = changeLedgerWithin(deps.Home, hookToldLock, func(ledger *hookLedger) error {
		if first = owed(ledger); first {
			ledger.place("claude", root).Told = true
		}
		return nil
	})
	if err != nil || !first {
		return ""
	}
	where := hookTarget("claude", root)
	if inHome, err := filepath.Rel(deps.Home, where); err == nil && !strings.HasPrefix(inHome, "..") {
		where = "~/" + inHome
	}
	return string(compactJSON(map[string]string{"systemMessage": fmt.Sprintf(
		"pdmux-agent added its hooks in %s. Your settings were not changed. Undo: %s hooks uninstall", where, deps.Executable)}))
}
