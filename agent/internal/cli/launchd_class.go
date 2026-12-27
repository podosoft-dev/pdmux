package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// launchd keeps the class it loaded a job with, also when the job starts again after an update.
// So the corrected file of an older install (launchd_repair.go) changes nothing by itself, and
// everything in the terminals stays slow until macOS reads that file. Measured on macOS 27.3.1:
// the same loop took 3.5 s in the background class and 0.58 s in the ordinary one.
//
// ⚠ THE AGENT ONLY SAYS SO, AND SAYS TO RESTART THE MAC. Loading the job again is not enough: a
// session engine or a tmux server that the slow job started lives on in the slow class, below an
// agent that is not in it any more (measured there too: the loop as slow as before). Whether a
// logout ends them is not known. A restart does, and when is a person's to decide.

// Why a Mac's terminals are slow, in the diagnostic's code.
const (
	slowRestart  = "slow_restart"
	slowNotFixed = "slow_not_fixed"
)

const (
	slowedDown   = "Programs in this host's terminals are slowed down: macOS runs the agent as a background job. "
	notReadAgain = "Its launchd file is right, but macOS has not read it again. "
	byRestart    = "Save your work, then restart the Mac. Programs in the terminals end."
	notCorrected = "The agent could not correct its launchd file. `pdmux-agent doctor` on the Mac says how to."
)

// tellSlow is the line for the host page about a job that runs in the background class. why is
// what kept its file from being corrected.
func (s *ServiceRepair) tellSlow(why string) {
	// Switched off, the agent says nothing of its service on Linux either.
	if s.Off {
		return
	}
	code, message := slowRestart, notReadAgain+byRestart
	if why != "" {
		code, message = slowNotFixed, notCorrected
	}
	s.notice.Store(&protocol.AgentDiagnostic{Level: protocol.DiagnosticWarn, Code: collect.CodeServicePrefix + code, Message: slowedDown + message})
}

// launchdFields reads what `launchctl print` says of a job.
func launchdFields(text string) map[string]string {
	fields := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		if key, val, ok := strings.Cut(strings.TrimSpace(line), " = "); ok {
			fields[key] = val
		}
	}
	return fields
}

// backgroundClass is what spawnType answers for a job that macOS slows down.
const backgroundClass = "background"

// spawnType is the class launchd loaded a job with, without its number: "background (5)",
// "daemon (3)" for Standard and for none. "" when launchctl does not say.
func spawnType(fields map[string]string) string {
	name, _, _ := strings.Cut(fields["spawn type"], " ")
	return name
}

const plutil = "/usr/bin/plutil"

type launchdDefinition struct {
	Label, ProcessType string
	ProgramArguments   []string
}

// ordinary is whether a job that is loaded from this definition is not slowed down.
func (d launchdDefinition) ordinary() bool { return d.ProcessType == "" || d.ProcessType == "Standard" }

// readLaunchd is the definition of label in the file at path.
func readLaunchd(run func(...string) (string, error), path, label string) (d launchdDefinition, ok bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0022 != 0 {
		return d, false
	}
	text, err := run(plutil, "-convert", "json", "-o", "-", path)
	if err != nil || json.Unmarshal([]byte(text), &d) != nil || d.Label != label {
		return d, false
	}
	return d, true
}

// launchdRun runs macOS's own tools with nothing of this process's environment.
func (h serviceHost) launchdRun(ctx context.Context) func(argv ...string) (string, error) {
	return func(argv ...string) (string, error) {
		return h.run(ctx, []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL=C"}, argv)
	}
}

// doctorLaunchd is doctor's line about the class of the job that starts this config's agent.
func (h serviceHost) doctorLaunchd(ctx context.Context, row Instance, off bool) Check {
	ctx, cancel := context.WithTimeout(ctx, guardTime)
	defer cancel()
	run := h.launchdRun(ctx)
	label := strings.TrimSuffix(filepath.Base(row.UnitPath), ".plist")
	domain, sudo := fmt.Sprintf("gui/%d", os.Getuid()), ""
	if !row.User {
		domain, sudo = "system", "sudo "
	}
	check := Check{Name: "service", OK: true}
	text, err := run("/bin/launchctl", "print", domain+"/"+label)
	class := spawnType(launchdFields(text))
	if err != nil || class == "" {
		check.Detail = "whether macOS slows down " + label + " is not known: launchctl does not show it in " + domain
		return check
	}
	if class != backgroundClass {
		check.Detail = label + ": macOS does not run it as a background job (its launchd type is " + class + ")"
		return check
	}
	check.Warn = !off
	d, ok := readLaunchd(run, row.UnitPath, label)
	switch {
	case !ok:
		check.Detail = slowedDown + "Its launchd file cannot be read: " + row.UnitPath
	case d.ordinary():
		check.Detail = slowedDown + notReadAgain + byRestart
	default:
		check.Detail = slowedDown + "Its launchd file asks for that. " + byRestart +
			" Before that, run: " + sudo + "plutil -replace ProcessType -string Standard " + shellQuote(row.UnitPath)
	}
	return check
}
