package cli

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// `install` and `uninstall` on Windows.
//
// There is one kind of install: for the account that runs it, in its own folders, started
// by a scheduled task. Unlike the systemd and launchd installs it starts the agent itself
// rather than printing the commands, because registering the task already needs every
// right that starting it does.

// When the scheduled task starts the agent.
const (
	StartAtBoot  = "boot"
	StartAtLogon = "logon"
)

// WindowsSystem is what an install does outside its own files. A test records it.
type WindowsSystem struct {
	Elevated   func() bool
	AccountSID func() (string, error)
	// Tasks runs schtasks and returns what it printed.
	Tasks func(argv ...string) (string, error)
	// TaskExists also answers for a task that this account may not read.
	TaskExists func(name string) bool
	// CanChangeTask reports whether this process may replace or delete the task. One that was
	// registered with administrator rights can be read without them, and not changed.
	CanChangeTask func(name string) bool
	// Alive reports whether pid is a running copy of binary, and Stop ends it.
	Alive func(pid int, binary string) bool
	Stop  func(pid int) error
	// CanStop reports whether this process has the rights to end pid.
	CanStop func(pid int) bool
	// RunsFrom reports whether any process runs a program that is in dir.
	RunsFrom func(dir string) bool
	// RemoveLater deletes a running program after it has ended.
	RemoveLater func(path string) error
	Sleep       func(time.Duration)
}

// WindowsPlan is every path of one installed agent.
type WindowsPlan struct {
	Task, ConfigPath, ExecPath, StateDir, Supervisor string
}

func planWindows(home, instance string) WindowsPlan {
	in := InstallInput{User: true, Home: home, Instance: instance, GOOS: "windows"}
	stateDir := StateDirFor(in)
	return WindowsPlan{
		Task:       suffixed("pdmux-agent", "", instance),
		ConfigPath: ConfigPathFor(in),
		ExecPath:   filepath.Join(home, ".local", "bin", suffixed("pdmux-agent", ".exe", instance)),
		StateDir:   stateDir,
		Supervisor: filepath.Join(stateDir, supervisorBinary),
	}
}

// windowsTaskMark is what a task that this installer registered has in its definition.
const windowsTaskMark = superviseArgument + " --config"

// taskXML is the scheduled task.
//
// S4U starts it at boot without a stored password and without anybody signing in. Its
// programs are in session 0, so a window they open is seen by nobody; a start at logon is
// in the person's own session. ExecutionTimeLimit PT0S is "no limit": the default ends a
// task after three days. Priority 5 is the normal one: the default, 7, is below it, and
// every program in the terminals would inherit that.
//
// ⚠ THE TIME TRIGGER BRINGS BACK A SUPERVISOR THAT WAS ENDED. RestartOnFailure does not: it
// is for a task that could not be started, and a killed one stayed down (measured on
// Windows 11). The task is started again every five minutes, of which IgnoreNew makes
// nothing while it runs.
func (p WindowsPlan) taskXML(sid, at string) string {
	trigger, logon := "<BootTrigger><Enabled>true</Enabled></BootTrigger>", "S4U"
	command, arguments := p.Supervisor, p.superviseArguments()
	if at == StartAtLogon {
		trigger = "<LogonTrigger><Enabled>true</Enabled><UserId>" + xmlEscape(sid) + "</UserId></LogonTrigger>"
		logon = "InteractiveToken"
		// A console program in the person's session has a window; conhost keeps it without one.
		command, arguments = `%SystemRoot%\System32\conhost.exe`, "--headless "+windowsQuote(p.Supervisor)+" "+arguments
	}
	return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>pdmux host agent</Description></RegistrationInfo>
  <Triggers>
    ` + trigger + `
    <TimeTrigger><Repetition><Interval>PT5M</Interval></Repetition><StartBoundary>2020-01-01T00:00:00</StartBoundary><Enabled>true</Enabled></TimeTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>` + xmlEscape(sid) + `</UserId><LogonType>` + logon + `</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>` + xmlEscape(command) + `</Command><Arguments>` + xmlEscape(arguments) + `</Arguments></Exec></Actions>
</Task>
`
}

func (p WindowsPlan) superviseArguments() string {
	return windowsTaskMark + " " + windowsQuote(p.ConfigPath) + " --exec " + windowsQuote(p.ExecPath) + " --state " + windowsQuote(p.StateDir)
}

func (p WindowsPlan) describe(at, server string) []string {
	when := "when Windows starts"
	if at == StartAtLogon {
		when = "when this account signs in"
	}
	return []string{
		fmt.Sprintf("write %s (this account and SYSTEM only) with server=%s token=%s", p.ConfigPath, server, log.Redacted),
		"copy the agent to " + p.ExecPath,
		"copy its supervisor to " + p.Supervisor,
		fmt.Sprintf("register the scheduled task %s, which starts it %s", p.Task, when),
		"start it",
	}
}

func windowsSystem(deps Deps) WindowsSystem {
	if deps.WindowsSystem != nil {
		return *deps.WindowsSystem
	}
	return defaultWindowsSystem()
}

// installedTask is the scheduled task of this name, whoever made it.
type installedTask struct {
	there bool
	// ours is that an install of this account made it. The names are the machine's, so
	// another account's agent has the same one.
	ours bool
	// at is when it starts the agent.
	at string
}

// above reports whether the installed agent has rights that this process does not.
func (p WindowsPlan) above(system WindowsSystem) bool {
	if system.TaskExists(p.Task) && !system.CanChangeTask(p.Task) {
		return true
	}
	pid := p.running(system)
	return pid != 0 && !system.CanStop(pid)
}

func (p WindowsPlan) task(system WindowsSystem) installedTask {
	definition, err := system.Tasks("/Query", "/TN", p.Task, "/XML")
	if err != nil {
		// Refused, or not there: schtasks says both with the same exit code.
		return installedTask{there: system.TaskExists(p.Task)}
	}
	found := installedTask{there: true, at: StartAtBoot}
	sid, err := system.AccountSID()
	found.ours = err == nil && strings.Contains(definition, windowsTaskMark) && strings.Contains(definition, "<UserId>"+sid+"</UserId>")
	if strings.Contains(definition, "<LogonTrigger>") {
		found.at = StartAtLogon
	}
	return found
}

// refuseWindows is why this install cannot be done, "" when it can. It is asked before an
// enrollment code is used up.
func (p WindowsPlan) refuseWindows(at string, system WindowsSystem) string {
	if at != StartAtBoot && at != StartAtLogon {
		return fmt.Sprintf("--at takes %s or %s, not %q", StartAtBoot, StartAtLogon, at)
	}
	if task := p.task(system); task.there && !task.ours {
		return fmt.Sprintf("a scheduled task called %s is there already, and it is not one that this account installed or may read. If it is yours, run this in PowerShell opened with \"Run as administrator\", or delete it if you made it by hand. If not, install beside it with --instance <name>", p.Task)
	}
	if p.above(system) {
		return "the agent is installed with administrator rights: run this in PowerShell opened with \"Run as administrator\""
	}
	if at == StartAtBoot && !system.Elevated() {
		return "starting the agent with Windows needs administrator rights: run this in PowerShell opened with \"Run as administrator\", or add --at logon to start it when you sign in"
	}
	return ""
}

func commandInstallWindows(ctx context.Context, args Args, resolved config.Resolved, deps Deps, logger *log.Logger) int {
	system := windowsSystem(deps)
	plan := planWindows(deps.Home, args.Instance)
	at := args.At
	if at == "" {
		at = StartAtBoot
		if task := plan.task(system); task.ours {
			// An upgrade keeps what was chosen.
			at = task.at
		}
	}
	if reason := plan.refuseWindows(at, system); reason != "" {
		logger.Error("Refusing to install", log.F("error", reason), log.F("hint", "nothing was changed and no enrollment code was used"))
		return exitRefused
	}
	sid, err := system.AccountSID()
	if err != nil {
		logger.Error("Refusing to install: cannot tell which account this is", log.F("error", err))
		return exitRefused
	}
	input := InstallInput{
		HooksOff: args.NoHooks, Server: resolved.Server, Token: resolved.Token, User: true,
		Instance: args.Instance, Home: deps.Home, Hostname: resolved.Hostname, GOOS: "windows",
	}
	input.Existing, err = readInstalled(plan.ConfigPath, false)
	if input.Existing != nil && resolved.Sources.Hostname == config.SourceFile {
		input.Hostname = ""
	}
	if err == nil {
		_, err = RenderConfig(input)
	}
	if err != nil {
		logger.Error("Refusing to install", log.F("error", err),
			log.F("hint", "nothing was changed and no enrollment code was used; repair the config file or move it away and run this again"))
		return exitRefused
	}
	if args.Code != "" {
		token, code := redeemForInstall(ctx, args, resolved, deps, logger)
		if code != exitOK {
			return code
		}
		input.Token = token
	}
	prefix := ""
	if args.DryRun {
		prefix = "[dry-run] would "
	}
	for _, line := range plan.describe(at, input.Server) {
		fmt.Fprintln(deps.Stdout, prefix+line)
	}
	if args.DryRun {
		return exitOK
	}
	text, err := RenderConfig(input)
	if err == nil {
		err = plan.apply(text, deps.Executable, sid, at, system)
	}
	if err != nil {
		logger.Error("The install did not finish", log.F("error", err),
			log.F("hint", "run it again with --token or a new code; the parts that were done are done again"))
		return exitFailed
	}
	fmt.Fprintf(deps.Stdout, "\nThe agent was started. Its log is %s\n", filepath.Join(plan.StateDir, superviseLogFile))
	if at == StartAtBoot {
		fmt.Fprintln(deps.Stdout, "It runs in the background session: a window opened from its terminals is not shown on the desktop.")
		// Windows starts an administrator's S4U task with all their rights, also with
		// RunLevel LeastPrivilege (measured on Windows 11).
		fmt.Fprintf(deps.Stdout, "%s is an administrator, so its terminals have administrator rights without asking. --at logon starts it without them.\n", deps.Username)
	}
	fmt.Fprintf(deps.Stdout, "Check it with: & \"%s\" doctor --config \"%s\"\n", plan.ExecPath, plan.ConfigPath)
	return exitOK
}

// apply puts the files in place, registers the task and starts it. Running it again
// upgrades in place: the agent restarts, and the open sessions do not end. One that fails
// after it stopped the agent starts it again.
func (p WindowsPlan) apply(configText, source, sid, at string, system WindowsSystem) (err error) {
	configDir := filepath.Dir(p.ConfigPath)
	for _, dir := range []string{configDir, p.StateDir, filepath.Dir(p.ExecPath)} {
		if err := os.MkdirAll(dir, state.DirMode); err != nil {
			return err
		}
	}
	// The folder first, so that the file is private from the moment it has a name.
	if err := sys.KeepPrivate(configDir); err != nil {
		return fmt.Errorf("cannot keep %s to this account: %w", configDir, err)
	}
	if err := sys.KeepPrivate(p.StateDir); err != nil {
		return fmt.Errorf("cannot keep %s to this account: %w", p.StateDir, err)
	}
	if err := writeFile(p.ConfigPath, configText, configMode, FileOwner{}); err != nil {
		return err
	}
	if err := sys.KeepPrivate(p.ConfigPath); err != nil {
		return fmt.Errorf("cannot keep %s to this account: %w", p.ConfigPath, err)
	}
	before := p.task(system)
	defer func() {
		if err != nil && before.ours {
			p.resume(system)
		}
	}()
	if err := p.stop(system); err != nil {
		return err
	}
	for _, destination := range []string{p.ExecPath, p.Supervisor} {
		if err := copyLinkBinary(source, destination); err != nil {
			return fmt.Errorf("copy the agent to %s: %w", destination, err)
		}
		_ = os.Remove(destination + ".old")
	}
	definition := filepath.Join(p.StateDir, "task.xml")
	if err := os.WriteFile(definition, utf16File(p.taskXML(sid, at)), state.FileMode); err != nil {
		return err
	}
	defer os.Remove(definition)
	if out, err := system.Tasks("/Create", "/TN", p.Task, "/XML", definition, "/F"); err != nil {
		return fmt.Errorf("cannot register the scheduled task %s: %v: %s", p.Task, err, strings.TrimSpace(out))
	}
	// The time trigger can have started the old supervisor in between. The task is not turned
	// off for that long: an install that is cut off would leave it off.
	if err := p.stop(system); err != nil {
		return err
	}
	if out, err := system.Tasks("/Run", "/TN", p.Task); err != nil {
		return fmt.Errorf("cannot start the scheduled task %s: %v: %s", p.Task, err, strings.TrimSpace(out))
	}
	for range 60 {
		if p.running(system) != 0 {
			return nil
		}
		system.Sleep(250 * time.Millisecond)
	}
	return fmt.Errorf("the scheduled task %s was started and the agent is not running; see %s", p.Task, filepath.Join(p.StateDir, superviseLogFile))
}

// running is the pid of this agent's supervisor, 0 when it is not running.
func (p WindowsPlan) running(system WindowsSystem) int {
	text, err := os.ReadFile(filepath.Join(p.StateDir, supervisorPIDFile))
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(text)))
	if err != nil || pid <= 0 || !system.Alive(pid, p.Supervisor) {
		return 0
	}
	return pid
}

// stop ends the supervisor, and with it the agent. Ending the task is not enough: Windows
// ends the process it started, which at logon is the console host and not the supervisor.
func (p WindowsPlan) stop(system WindowsSystem) error {
	_, _ = system.Tasks("/End", "/TN", p.Task)
	pid := p.running(system)
	if pid == 0 {
		return nil
	}
	if err := system.Stop(pid); err != nil && system.Alive(pid, p.Supervisor) {
		return fmt.Errorf("cannot stop the running agent (supervisor %d): %w", pid, err)
	}
	for range 50 {
		if !system.Alive(pid, p.Supervisor) {
			return nil
		}
		system.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("the running agent did not stop (supervisor %d)", pid)
}

// resume undoes stop.
func (p WindowsPlan) resume(system WindowsSystem) {
	restoreMissing(p.ExecPath)
	restoreMissing(p.Supervisor)
	_, _ = system.Tasks("/Run", "/TN", p.Task)
}

func utf16File(text string) []byte {
	out := []byte{0xFF, 0xFE}
	for _, unit := range utf16.Encode([]rune(text)) {
		out = binary.LittleEndian.AppendUint16(out, unit)
	}
	return out
}

// installedInstances is every agent installed here, with what starts it.
func installedInstances(deps Deps) []Instance {
	in := InstancesInput{Roots: DefaultInstanceRoots(deps.Home)}
	if linkGOOS(deps) == "windows" {
		system := windowsSystem(deps)
		in.Task = func(instance string) (string, bool) {
			plan := planWindows(deps.Home, instance)
			return plan.Task, plan.task(system).ours
		}
	}
	return ScanInstances(in)
}

// doctorTask says whether the installed agent of this config file is started by its task
// and running. ok is false for a config file that this installer did not write.
func doctorTask(deps Deps, configPath string) (check Check, ok bool) {
	instance, named := InstanceFromConfigName(filepath.Base(configPath))
	if !named {
		return Check{}, false
	}
	plan := planWindows(deps.Home, instance)
	if !strings.EqualFold(filepath.Clean(configPath), plan.ConfigPath) {
		return Check{}, false
	}
	system := windowsSystem(deps)
	check = Check{Name: "service"}
	task := plan.task(system)
	switch pid := plan.running(system); {
	case !task.there:
		check.Detail = "no scheduled task starts this agent; run install again"
	case !task.ours:
		check.OK, check.Warn = true, true
		check.Detail = fmt.Sprintf("the scheduled task %s is not one that this account installed or may read, so remote updates need whatever starts the agent to start it again", plan.Task)
	case pid == 0:
		check.Detail = fmt.Sprintf("the scheduled task %s is there and the agent is not running; start it with: schtasks /Run /TN %s", plan.Task, plan.Task)
	default:
		check.OK = true
		check.Detail = fmt.Sprintf("the scheduled task %s runs it (supervisor %d)", plan.Task, pid)
	}
	return check, true
}

// takeOutHooks takes this account's AI CLI hooks out, unless another agent of the account
// uses them. On Windows the agent puts none in by itself (autoHooks), so they are there only
// when a person ran `hooks install`, which the ledger remembers.
func takeOutHooks(args Args, deps Deps, instance, would string) bool {
	if !exists(hookLedgerPath(deps.Home)) {
		return true
	}
	var shares []string
	for _, row := range installedInstances(deps) {
		if row.User && row.Name != instance {
			shares = append(shares, row.Label())
		}
	}
	if len(shares) > 0 {
		fmt.Fprintf(deps.Stdout, "%sleft the AI CLI hooks: another agent of this account uses them (%s)\n", would, strings.Join(shares, ", "))
		return true
	}
	argv := []string{"uninstall", "--with-agent"}
	if args.DryRun {
		argv = append(argv, "--dry-run")
	}
	return commandHooks(argv, deps) == exitOK
}

func commandUninstallWindows(args Args, deps Deps) int {
	system := windowsSystem(deps)
	if err := ValidateInstance(args.Instance); err != nil {
		fmt.Fprintln(deps.Stderr, err)
		return exitRefused
	}
	plan := planWindows(deps.Home, args.Instance)
	task := plan.task(system)
	switch {
	case task.there && !task.ours:
		fmt.Fprintf(deps.Stderr, "The scheduled task %s is not one that this account installed or may read, so nothing was changed. If it is yours, run this in PowerShell opened with \"Run as administrator\".\n", plan.Task)
		return exitRefused
	case plan.above(system):
		fmt.Fprintln(deps.Stderr, "The agent has administrator rights, so nothing was changed. Run this in PowerShell opened with \"Run as administrator\".")
		return exitRefused
	case !task.there && !exists(plan.ConfigPath):
		fmt.Fprintln(deps.Stderr, "No such agent is installed here for this account.")
		return exitRefused
	}
	would := ""
	if args.DryRun {
		would = "[dry-run] would have: "
	}
	say := func(line string) { fmt.Fprintln(deps.Stdout, would+line) }
	fail := func(what string, err error) int {
		fmt.Fprintf(deps.Stderr, "Cannot %s: %v\nRun this again; what is already gone is passed over.\n", what, err)
		return exitFailed
	}
	if !takeOutHooks(args, deps, args.Instance, would) {
		fmt.Fprintln(deps.Stderr, "The hooks could not be taken out, so the agent is still installed. Fix what is said above and run this again.")
		return exitFailed
	}
	if !args.DryRun {
		if err := plan.stop(system); err != nil {
			plan.resume(system)
			return fail("stop the agent", err)
		}
		if task.there {
			if out, err := system.Tasks("/Delete", "/TN", plan.Task, "/F"); err != nil {
				return fail("delete the scheduled task "+plan.Task, fmt.Errorf("%v: %s", err, strings.TrimSpace(out)))
			}
			// Its time trigger can have started it once more.
			if err := plan.stop(system); err != nil {
				return fail("stop the agent", err)
			}
		}
	}
	say("stopped the agent and deleted the scheduled task " + plan.Task)

	kept, err := plan.removeState(args.DryRun, system)
	if err != nil {
		return fail("delete "+plan.StateDir, err)
	}
	say("deleted the agent's state in " + plan.StateDir)
	var files []string
	for _, suffix := range []string{".bak", ".bak.1", ".new", ".old", ".restore", ".failed", ""} {
		files = append(files, plan.ExecPath+suffix)
	}
	// The program and the config file last: a second run is started from the one, and finds
	// the agent by the other.
	for _, file := range append(files, plan.ConfigPath) {
		if _, err := os.Lstat(file); errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if !args.DryRun {
			if err := plan.remove(file, deps.Executable, system); err != nil {
				return fail("delete "+file, err)
			}
		}
		say("deleted " + file)
	}
	if kept != "" {
		fmt.Fprintf(deps.Stdout, "\nTerminals are still open, so their files stay in %s. Delete that folder once they have ended.\n", kept)
	}
	if ledger := hookLedgerPath(deps.Home); exists(ledger) {
		// Deleted, a later install would put back the hooks a person took out.
		fmt.Fprintf(deps.Stdout, "\nLeft in place: what was chosen about the AI CLI hooks (%s).\n", ledger)
	}
	fmt.Fprintln(deps.Stdout, "\nDelete the host in the dashboard too.")
	return exitOK
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// remove deletes one file; the program that is running this is moved out of the way and
// deleted once it has ended.
func (p WindowsPlan) remove(file, self string, system WindowsSystem) error {
	if strings.EqualFold(file, self) {
		aside := filepath.Join(os.TempDir(), fmt.Sprintf("pdmux-agent-removed-%d.exe", os.Getpid()))
		if err := os.Rename(file, aside); err != nil {
			// Another drive: it stays where it is until it has ended.
			aside = file
		}
		return system.RemoveLater(aside)
	}
	var err error
	for range 25 {
		if err = os.Remove(file); err == nil || errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		// A process that was just ended can hold its file for a moment.
		system.Sleep(200 * time.Millisecond)
	}
	return err
}

// removeState deletes the state directory, except the agents installed beside this one
// (`i`) and the session files while a terminal is open. kept is where those are.
func (p WindowsPlan) removeState(dryRun bool, system WindowsSystem) (kept string, err error) {
	entries, err := os.ReadDir(p.StateDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	sessions := filepath.Join(p.StateDir, "sessions")
	open := system.RunsFrom(sessions)
	for _, entry := range entries {
		path := filepath.Join(p.StateDir, entry.Name())
		if entry.Name() == "i" {
			continue
		}
		if path == sessions && open {
			kept = sessions
			continue
		}
		if dryRun {
			continue
		}
		for range 25 {
			if err = os.RemoveAll(path); err == nil {
				break
			}
			system.Sleep(200 * time.Millisecond)
		}
		if err != nil {
			return kept, err
		}
	}
	if !dryRun {
		// Goes only when it is empty.
		_ = os.Remove(p.StateDir)
	}
	return kept, nil
}
