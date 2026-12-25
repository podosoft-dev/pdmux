package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const linkLaunchdLabel = "dev.pdmux.link"

func managedLabel(label string) bool {
	_, agent := InstanceFromPlistName(label + ".plist")
	_, link := unsuffixed(linkLaunchdLabel, ".plist", ".", label+".plist")
	return agent || link
}

// The service runs this binary or, during an update, its parent. Never
// identify it from inherited environment variables alone. A terminal in this
// very service can run the same command with the same environment.
func (s *ServiceRepair) repairLaunchd(ctx context.Context) string {
	if s.host.goos != "darwin" || !managedLabel(s.launchLabel) {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, guardTime)
	defer cancel()
	run := func(argv ...string) (string, error) {
		return s.host.run(ctx, []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL=C"}, argv)
	}
	const unknown = "Cannot verify the launchd service for terminal scheduling."
	pid := fmt.Sprint(s.pid)
	label := s.launchLabel
	otherPID := false
	// An unprivileged daemon can also have a GUI login with the same label.
	// Match both the pid in the loaded domain and the installer's exact path.
	for _, system := range []bool{false, true} {
		domain, root := fmt.Sprintf("gui/%d", s.uid), s.host.roots.UserLaunchd
		if system {
			if strings.HasPrefix(label, linkLaunchdLabel) {
				break
			}
			domain, root = "system", s.host.roots.SystemLaunchd
		}
		text, err := run("/bin/launchctl", "print", domain+"/"+label)
		if err != nil {
			continue
		}
		fields := map[string]string{}
		for _, line := range strings.Split(text, "\n") {
			key, val, ok := strings.Cut(strings.TrimSpace(line), " = ")
			if ok {
				fields[key] = val
			}
		}
		if fields["pid"] != pid {
			otherPID = otherPID || fields["pid"] != ""
			continue
		}
		path := filepath.Join(root, label+".plist")
		if !filepath.IsAbs(path) || fields["path"] != path || fields["program"] == "" {
			return unknown
		}
		return s.enforceScheduling(run, path, label, fields["program"], system)
	}
	if otherPID {
		return ""
	}
	return unknown
}

type launchdDefinition struct {
	Label, ProcessType string
	ProgramArguments   []string
}

// plutil handles both XML and binary files. Only the fixed key and value
// cross the privilege boundary. Never return command output (it can include
// service environment variables) to the updater or the log.
func (s *ServiceRepair) enforceScheduling(run func(...string) (string, error), path, label, program string, system bool) string {
	const plutil = "/usr/bin/plutil"
	read := func() (launchdDefinition, bool) {
		var d launchdDefinition
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0022 != 0 {
			return d, false
		}
		text, err := run(plutil, "-convert", "json", "-o", "-", path)
		if err != nil || json.Unmarshal([]byte(text), &d) != nil || d.Label != label {
			return d, false
		}
		args := d.ProgramArguments
		if len(args) < 2 || args[0] != program || args[1] != "run" {
			return d, false
		}
		if strings.HasPrefix(label, linkLaunchdLabel) {
			return d, len(args) == 4 && args[2] == "--config" && filepath.IsAbs(args[3])
		}
		return d, len(args) == 2
	}
	d, ok := read()
	if !ok {
		return "Cannot verify the installed launchd definition of " + label + "."
	}
	if d.ProcessType == "" || d.ProcessType == "Standard" {
		return ""
	}
	if d.ProcessType != "Background" {
		return "Set ProcessType to Standard in " + label + " before updating."
	}
	if s.Off {
		return "Service repair is disabled. Set ProcessType to Standard in " + label + " before updating."
	}
	argv := []string{plutil, "-replace", "ProcessType", "-string", "Standard", path}
	if system && s.uid != 0 {
		argv = append([]string{"/usr/bin/sudo", "-n"}, argv...)
	}
	_, err := run(argv...)
	after, ok := read()
	if err != nil || !ok || after.ProcessType != "Standard" || !slices.Equal(d.ProgramArguments, after.ProgramArguments) {
		return "Cannot persist ProcessType Standard for " + label + ". Check the plist permissions before updating."
	}
	s.Logger.Info("Set launchd ProcessType to Standard for the next service load")
	return ""
}
