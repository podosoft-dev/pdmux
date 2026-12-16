// The server link's service: planned by pure functions, applied by link.go.
//
// A signed-in desktop keeps its computer reachable from the server while the
// app is closed by running a second agent (the "link") as a per-user background
// service. It holds its own token, dials the server directly and serves the
// SAME session engines as the desktop's embedded agent (`sessionRoot` in its
// config). Everything here is per user: no root, no elevation, no system unit.
//
// What keeps sessions alive when the service stops or restarts is the same on
// every platform, and it is the reason the plan looks the way it does: the
// engine is started detached (its own session or process group), and the
// service manager is told to stop only the agent process.
package cli

import (
	"fmt"
	"path"
	"path/filepath"
	"strings"
)

// LinkPlatform is the per-user service mechanism of one OS.
type LinkPlatform string

const (
	LinkSystemd LinkPlatform = "systemd"
	LinkLaunchd LinkPlatform = "launchd"
	LinkWindows LinkPlatform = "windows"
)

// linkRunKey is the per-user start-at-logon list on Windows. Writing a value
// under HKCU needs no administrator rights, whereas registering a Windows service
// does; and a Run entry starts in the user's own interactive logon session with
// the user's environment, the same place and environment the desktop app (and so
// the embedded agent) runs in, which is where ConPTY shells belong. The cost: it
// starts only at logon and nothing restarts it if it exits (the next app start
// reinstalls it).
//
// Both agents run as the same user, so both may open the engine's named pipe:
// its ACL grants the current user's SID and SYSTEM (session/ipc_windows.go), and
// the endpoint secret is in the engine root, readable only by that user.
const linkRunKey = `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`

// LinkInput is everything a link plan is computed from.
type LinkInput struct {
	// ConfigPath is the link's 0600 config file, absolute.
	ConfigPath string
	// Name tells two links of one account apart; empty is the usual single link.
	Name string
	Home string
	// UID is the numeric user id, for launchd's `gui/<uid>` domain.
	UID  string
	GOOS string
	// Env is the environment `link install` runs in; LinkServiceEnv picks from it.
	Env map[string]string
}

// LinkStepKind is what one step of a plan does.
type LinkStepKind string

const (
	// StepRun runs Argv.
	StepRun LinkStepKind = "run"
	// StepStopPID stops the process recorded in the link's pid file, and nothing
	// else (Windows; the engine is a separate detached process).
	StepStopPID LinkStepKind = "stop-pid"
	// StepStartDetached starts the binary as Argv describes, detached (Windows).
	StepStartDetached LinkStepKind = "start-detached"
)

// LinkStep is one command of a plan.
type LinkStep struct {
	Kind LinkStepKind
	Argv []string
	// Ignore says a failure is expected and harmless (stopping a service that is
	// not loaded, removing what is already gone).
	Ignore bool
	// Retries is how many more times to try after a failure, one second apart.
	Retries int
}

// LinkPlan is the decided shape of one link's service.
type LinkPlan struct {
	Platform LinkPlatform
	// Service is the id an operator uses: the unit name, the launchd label or the
	// Run value name.
	Service string
	// Binary is the copy of the agent the service starts, beside the config.
	Binary string
	// StateDir is the link's own state directory (link.json, the pid file). It is
	// never the embedded agent's: the two share only the engine root.
	StateDir string
	// Definition is the unit or plist path; on Windows the registry value.
	Definition string
	// Content is the unit or plist text; on Windows the Run value's command line.
	Content string
	// Install runs after the binary and the definition are in place (Windows:
	// Before runs first, to free the binary). Remove runs Before, then the files
	// are deleted, then After. SelfRemove is the same from inside the running link.
	BeforeInstall, Install            []LinkStep
	BeforeRemove, AfterRemove         []LinkStep
	BeforeSelfRemove, AfterSelfRemove []LinkStep
	// Running answers "is it running": a command whose success (systemd) or
	// output (launchd, `state = running`) says so. Empty on Windows, which reads
	// the pid file instead.
	Running []string
}

// LinkPlatformFor maps a GOOS onto its per-user service mechanism.
func LinkPlatformFor(goos string) (LinkPlatform, bool) {
	switch goos {
	case "linux":
		return LinkSystemd, true
	case "darwin":
		return LinkLaunchd, true
	case "windows":
		return LinkWindows, true
	default:
		return "", false
	}
}

// LinkStateDir is the link's state directory: beside its config, named after it.
// Derived rather than configured so a Windows start at logon (which cannot set
// an environment variable) finds the same one.
func LinkStateDir(configPath string) string {
	return strings.TrimSuffix(configPath, filepath.Ext(configPath)) + ".state"
}

func linkBase(name string) string { return suffixed("pdmux-link", "", name) }

// PlanLink decides every path, file and command of one link.
func PlanLink(in LinkInput) (LinkPlan, error) {
	platform, ok := LinkPlatformFor(in.GOOS)
	if !ok {
		return LinkPlan{}, fmt.Errorf("the server link supports linux, macOS and Windows; this host runs %s", in.GOOS)
	}
	if err := ValidateInstance(in.Name); err != nil {
		return LinkPlan{}, err
	}
	if !isAbsFor(in.GOOS, in.ConfigPath) {
		return LinkPlan{}, fmt.Errorf("the link config path must be absolute: %q", in.ConfigPath)
	}
	directory := dirFor(in.GOOS, in.ConfigPath)
	plan := LinkPlan{Platform: platform, StateDir: LinkStateDir(in.ConfigPath)}
	base := linkBase(in.Name)
	switch platform {
	case LinkSystemd:
		unit := base + ".service"
		plan.Service = unit
		plan.Binary = path.Join(directory, base)
		plan.Definition = path.Join(in.Home, ".config", "systemd", "user", unit)
		plan.Content = RenderLinkUnit(plan.Binary, in.ConfigPath, LinkServiceEnv(in.Env, in.GOOS))
		systemctl := func(args ...string) []string { return append([]string{"systemctl", "--user"}, args...) }
		plan.Install = []LinkStep{
			{Kind: StepRun, Argv: systemctl("daemon-reload")},
			{Kind: StepRun, Argv: systemctl("enable", unit)},
			// Restart starts a stopped unit too, so one sequence installs and
			// upgrades. KillMode=process keeps the engine through it.
			{Kind: StepRun, Argv: systemctl("restart", unit)},
		}
		plan.BeforeRemove = []LinkStep{{Kind: StepRun, Argv: systemctl("disable", "--now", unit), Ignore: true}}
		plan.AfterRemove = []LinkStep{
			{Kind: StepRun, Argv: systemctl("daemon-reload"), Ignore: true},
			{Kind: StepRun, Argv: systemctl("reset-failed", unit), Ignore: true},
		}
		// From inside the unit: `stop` would wait for its own process to end, so
		// it is queued (--no-block) last, after the files are gone. A stopped
		// unit is not restarted by Restart=always.
		//
		// ⚠ NO daemon-reload HERE. Reloading after the unit file is deleted
		// unloads its settings, and the stop then runs with the default
		// KillMode=control-group: measured, it ended the engine and every program
		// in it. The loaded unit keeps KillMode=process until it has stopped.
		plan.BeforeSelfRemove = []LinkStep{{Kind: StepRun, Argv: systemctl("disable", unit), Ignore: true}}
		plan.AfterSelfRemove = []LinkStep{{Kind: StepRun, Argv: systemctl("--no-block", "stop", unit)}}
		plan.Running = systemctl("is-active", "--quiet", unit)
	case LinkLaunchd:
		label := "dev.pdmux.link"
		if in.Name != "" {
			label = "dev.pdmux.link." + in.Name
		}
		domain := "gui/" + in.UID
		plan.Service = label
		plan.Binary = path.Join(directory, base)
		plan.Definition = path.Join(in.Home, "Library", "LaunchAgents", label+".plist")
		logPath := path.Join(in.Home, "Library", "Logs", base+".log")
		plan.Content = RenderLinkPlist(label, plan.Binary, in.ConfigPath, logPath, LinkServiceEnv(in.Env, in.GOOS))
		bootout := []string{"launchctl", "bootout", domain + "/" + label}
		plan.Install = []LinkStep{
			// Unloads the previous job on an upgrade; not loaded is fine.
			{Kind: StepRun, Argv: bootout, Ignore: true},
			// A job someone disabled stays disabled across bootstrap otherwise.
			{Kind: StepRun, Argv: []string{"launchctl", "enable", domain + "/" + label}, Ignore: true},
			// bootout returns before launchd has finished unloading, and bootstrap
			// then fails with an I/O error; a few seconds settle it.
			{Kind: StepRun, Argv: []string{"launchctl", "bootstrap", domain, plan.Definition}, Retries: 5},
		}
		plan.BeforeRemove = []LinkStep{{Kind: StepRun, Argv: bootout, Ignore: true}}
		// From inside the job: bootout ends this process, so it is last.
		plan.AfterSelfRemove = []LinkStep{{Kind: StepRun, Argv: bootout}}
		plan.Running = []string{"launchctl", "print", domain + "/" + label}
	case LinkWindows:
		plan.Service = base
		plan.Binary = joinWindows(directory, base+".exe")
		plan.Definition = linkRunKey + `\` + base
		plan.Content = windowsQuote(plan.Binary) + " run --config " + windowsQuote(in.ConfigPath)
		plan.BeforeInstall = []LinkStep{{Kind: StepStopPID, Ignore: true}}
		plan.Install = []LinkStep{
			{Kind: StepRun, Argv: []string{"reg", "add", linkRunKey, "/v", base, "/t", "REG_SZ", "/d", plan.Content, "/f"}},
			{Kind: StepStartDetached, Argv: []string{plan.Binary, "run", "--config", in.ConfigPath}},
		}
		deleteValue := LinkStep{Kind: StepRun, Argv: []string{"reg", "delete", linkRunKey, "/v", base, "/f"}, Ignore: true}
		plan.BeforeRemove = []LinkStep{deleteValue, {Kind: StepStopPID, Ignore: true}}
		plan.BeforeSelfRemove = []LinkStep{deleteValue}
	}
	return plan, nil
}

// RenderLinkUnit is the link's systemd --user unit.
func RenderLinkUnit(binary, configPath string, env [][2]string) string {
	lines := []string{
		"[Unit]",
		"Description=pdmux server link",
		"Documentation=https://github.com/podosoft-dev/pdmux",
		// Same reason as the host unit: Restart=always must mean always.
		"StartLimitIntervalSec=0",
		"",
		"[Service]",
		"Type=simple",
		fmt.Sprintf("ExecStart=%s run --config %s", systemdQuote(binary), systemdQuote(configPath)),
		"Restart=always",
		"RestartSec=5",
		// ⚠ LOAD-BEARING. The session engine this agent starts is a descendant in
		// this unit's cgroup. The default KillMode=control-group would end it, and
		// every program in it, on each restart, upgrade and removal of the link.
		"KillMode=process",
		// Same cgroup: one program in it that runs out of memory must not end the rest.
		"OOMPolicy=continue",
	}
	for _, pair := range env {
		lines = append(lines, "Environment="+systemdQuote(pair[0]+"="+pair[1]))
	}
	lines = append(lines, "", "[Install]", "WantedBy=default.target")
	return strings.Join(lines, "\n") + "\n"
}

// RenderLinkPlist is the link's LaunchAgent.
//
// Keys relied on, from launchd.plist(5) (Apple's man page as shipped with
// Xcode, read 2026-12-13 at https://keith.github.io/xcode-man-pages/launchd.plist.5.html):
//   - KeepAlive true: "unconditionally keep the job alive"; it also implies
//     RunAtLoad, which is stated as well for a reader.
//   - ThrottleInterval 5: spawn at most once every 5 seconds (the default is 10).
//   - AbandonProcessGroup true: "When a job dies, launchd kills any remaining
//     processes with the same process group ID as the job. Setting this key to
//     true disables that behavior." The equivalent of systemd's KillMode=process.
//     The engine also starts in its own session (setsid), so it is not in the
//     job's group anyway; this key covers what the agent runs in its own group,
//     such as the launchctl it runs to remove itself.
//   - ProcessType Background, EnvironmentVariables, StandardOutPath and
//     StandardErrorPath.
//
// A user agent runs only while its user is logged in and receives SIGTERM at
// logout (Apple, "Creating Launch Daemons and Agents", read 2026-12-13).
func RenderLinkPlist(label, binary, configPath, logPath string, env [][2]string) string {
	var body strings.Builder
	body.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	body.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n")
	body.WriteString(`<plist version="1.0">` + "\n<dict>\n")
	writePlistString(&body, "Label", label)
	body.WriteString("  <key>ProgramArguments</key>\n  <array>\n")
	for _, argument := range []string{binary, "run", "--config", configPath} {
		fmt.Fprintf(&body, "    <string>%s</string>\n", xmlEscape(argument))
	}
	body.WriteString("  </array>\n")
	body.WriteString("  <key>RunAtLoad</key>\n  <true/>\n")
	body.WriteString("  <key>KeepAlive</key>\n  <true/>\n")
	body.WriteString("  <key>ThrottleInterval</key>\n  <integer>5</integer>\n")
	body.WriteString("  <key>AbandonProcessGroup</key>\n  <true/>\n")
	writePlistString(&body, "ProcessType", "Background")
	writePlistString(&body, "StandardOutPath", logPath)
	writePlistString(&body, "StandardErrorPath", logPath)
	if len(env) > 0 {
		body.WriteString("  <key>EnvironmentVariables</key>\n  <dict>\n")
		for _, pair := range env {
			fmt.Fprintf(&body, "    <key>%s</key>\n    <string>%s</string>\n", xmlEscape(pair[0]), xmlEscape(pair[1]))
		}
		body.WriteString("  </dict>\n")
	}
	body.WriteString("</dict>\n</plist>\n")
	return body.String()
}

// systemdQuote quotes one word for a unit file: backslash and double quote
// escaped, and `%` (a specifier) and `$` (a variable) doubled.
func systemdQuote(value string) string {
	value = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "%", "%%", "$", "$$").Replace(value)
	return `"` + value + `"`
}

// windowsQuote quotes one argument of a command line (paths cannot hold `"`).
func windowsQuote(value string) string { return `"` + value + `"` }

// The plan is computed for any GOOS from any build, so Windows paths are
// handled by hand rather than through this build's filepath.
func isAbsFor(goos, file string) bool {
	if goos != "windows" {
		return strings.HasPrefix(file, "/")
	}
	return len(file) >= 3 && file[1] == ':' && (file[2] == '\\' || file[2] == '/') || strings.HasPrefix(file, `\\`)
}

func dirFor(goos, file string) string {
	if goos != "windows" {
		return path.Dir(file)
	}
	cut := strings.LastIndexAny(file, `\/`)
	if cut < 0 {
		return file
	}
	return file[:cut]
}

func joinWindows(directory, name string) string {
	return strings.TrimRight(directory, `\/`) + `\` + name
}
