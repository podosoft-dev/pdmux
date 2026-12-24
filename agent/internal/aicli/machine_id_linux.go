package aicli

import (
	"os"
	"regexp"
	"strings"
)

// machineShape is an id that was made: an image can have the file empty, or say "uninitialized".
var machineShape = regexp.MustCompile(`^[0-9a-f]{32}$`)

// MachineID is what tells this machine from another that shares its home. It is not kept in the
// home or the state folder, which may be the shared ones.
func MachineID() string { return machineIDFrom("/etc/machine-id", "/var/lib/dbus/machine-id") }

func machineIDFrom(files ...string) string {
	for _, file := range files {
		if raw, err := os.ReadFile(file); err == nil && machineShape.MatchString(strings.TrimSpace(string(raw))) {
			return strings.TrimSpace(string(raw))
		}
	}
	// A container often has none. Its name is all that tells it from the next one.
	name, err := os.Hostname()
	if err != nil || name == "" {
		return ""
	}
	return "host " + name
}
