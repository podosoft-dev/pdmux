package cli

import "slices"

// localNetworkAdvice has no state in it: macOS has no call that tells it, and trying an address
// answers for the program that started `doctor`, not for the agent.
//
// ⚠ IT SAYS WHY THE REPORT CAN BE ALL GOOD BESIDE AN AGENT THAT GETS NOWHERE. What is run from
// Terminal or over ssh has the access without asking (Apple's TN3179), and so has this report.
const localNetworkAdvice = `from macOS 15 on, this agent and every program in its sessions reach other machines on your local network only if you allow it. ` +
	`If one gets "No route to host", turn on the entry that starts with pdmux-agent in System Settings > Privacy & Security > Local Network. ` +
	"Programs run from Terminal or over ssh are always allowed, so the connection check here can pass without it"

// doctorLocalNetwork is doctor's line about the macOS Local Network permission; ok is false where
// none is needed: a system service (a launchd daemon) has the access, as an agent started by hand has.
func doctorLocalNetwork(goos string, installed []Instance, configPath string) (check Check, ok bool) {
	if goos != "darwin" || configPath == "" || !slices.ContainsFunc(installed, func(row Instance) bool {
		return row.Platform == PlatformLaunchd && row.User && row.UnitPath != "" && row.ConfigPath == configPath
	}) {
		return Check{}, false
	}
	return Check{Name: "local network", OK: true, Detail: localNetworkAdvice}, true
}
