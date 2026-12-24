package aicli

import (
	"context"
	"regexp"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

var platformUUID = regexp.MustCompile(`"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"`)

// MachineID is what tells this machine from another that shares its home: the hardware's own
// id. "" when it cannot be read, and then nothing is installed: the name of a Mac changes with
// the network, and another folder at each start would leave the last one behind.
func MachineID() string {
	said := sys.Run(context.Background(), "/usr/sbin/ioreg", []string{"-rd1", "-c", "IOPlatformExpertDevice"}, sys.Options{TimeoutMs: 10_000})
	if found := platformUUID.FindStringSubmatch(said.Stdout); found != nil {
		return found[1]
	}
	return ""
}
