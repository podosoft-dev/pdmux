package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/collect"
	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/state"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// The agent puts right two settings of its own systemd service that an older installer did
// not write. Everything a terminal runs is in the service's cgroup, so systemd's defaults
// turn one program's end into everybody's: OOMPolicy=stop ends the service when the kernel
// ends any process in it for memory, and KillMode=control-group ends every process when the
// service stops. An update replaces the binary and never the unit, so only the running agent
// is there to do it.
//
// ⚠ THE RULES THIS KEEPS:
//   - only its own service: the unit this process runs in, and is the main process of;
//   - an operator's value wins: a key written in the unit or in another drop-in is left, and
//     so is everything when a file cannot be read. systemd's default is not a choice;
//   - one drop-in file with a text compiled in here, then `daemon-reload`. Never a start, a
//     stop or a restart;
//   - root's help only from `sudo -n`, which never asks, and only for an account in an
//     administrators' group: elsewhere a refused sudo may send the administrator a mail.
//     Nothing from the server, the config file or the environment is in that command;
//   - one try per agent version. A refusal counts as one.

// serviceDropIn is the one file this writes, in the unit's `.d` folder. An operator's own
// `systemctl edit` makes `override.conf`, which is read after it and so wins.
const serviceDropIn = "50-pdmux-agent.conf"

type serviceSetting struct{ key, value string }

func (s serviceSetting) String() string { return s.key + "=" + s.value }

var serviceSettings = []serviceSetting{{"OOMPolicy", "continue"}, {"KillMode", "process"}}

const serviceDropInHead = `# Written by pdmux-agent, so that a program that runs out of memory (OOMPolicy) or a restart
# of the agent (KillMode) does not end the terminals of this host.
# For another value, run "systemctl edit" on this service. To have the agent leave the service
# alone, put "serviceRepair": false in its config file and delete this file.
[Service]
`

// serviceText is the drop-in that sets keys, "" for none. These are the only texts it ever
// has, so a file with any other is one somebody changed.
func serviceText(keys []string) string {
	text := ""
	for _, setting := range serviceSettings {
		if slices.Contains(keys, setting.key) {
			text += setting.String() + "\n"
		}
	}
	if text == "" {
		return ""
	}
	return serviceDropInHead + text
}

// keysOfServiceText is the keys one of serviceText's texts sets; ok is false for any other.
func keysOfServiceText(text string) (keys []string, ok bool) {
	for _, keys := range [][]string{nil, {"OOMPolicy"}, {"KillMode"}, {"OOMPolicy", "KillMode"}} {
		if serviceText(keys) == text {
			return keys, true
		}
	}
	return nil, false
}

// Why the service could not be put right. They are in the diagnostic's code.
const (
	repairRefused    = "sudo_refused"
	repairNotAdmin   = "not_admin"
	repairNoSudo     = "no_sudo"
	repairFailed     = "repair_failed"
	repairNotApplied = "not_applied"
)

var repairReasons = map[string]string{
	repairRefused:    "The agent cannot change that itself: sudo asks for a password or does not allow it",
	repairNotAdmin:   "The agent cannot change that itself: its account is in none of the groups sudo, wheel and admin",
	repairNoSudo:     "The agent cannot change that itself: this host has no sudo",
	repairFailed:     "The agent tried to change that and failed; its log says why",
	repairNotApplied: "The agent changed that once, and it is not in force now",
}

// serviceUnit is the systemd unit an agent runs under.
type serviceUnit struct {
	name string
	user bool
}

func (u serviceUnit) systemctl(args ...string) []string {
	if u.user {
		return append([]string{"--user"}, args...)
	}
	return args
}

// folder is where this unit's drop-ins are, beside the unit the installer writes.
func (u serviceUnit) folder(roots InstanceRoots) string {
	if u.user {
		return filepath.Join(roots.UserSystemd, u.name+".d")
	}
	return filepath.Join(roots.SystemSystemd, u.name+".d")
}

// serviceName is what a unit name may be to become part of a command.
var serviceName = regexp.MustCompile(`^[A-Za-z0-9:_.@-]+\.service$`)

// unitOfProcess reads a unit out of /proc/<pid>/cgroup; ok is false when that is not one
// this installer names. Only such a unit is ever changed.
func unitOfProcess(cgroup string) (unit serviceUnit, ok bool) {
	unit, _ = anyUnitOfProcess(cgroup)
	if _, ours := InstanceFromUnitName(unit.name); ours && serviceName.MatchString(unit.name) {
		return unit, true
	}
	return serviceUnit{}, false
}

// anyUnitOfProcess is the same for a service of any name: one somebody wrote or renamed, or one
// that has nothing to do with pdmux and started the terminal this runs in.
func anyUnitOfProcess(cgroup string) (unit serviceUnit, ok bool) {
	for line := range strings.Lines(cgroup) {
		// `0::/system.slice/x.service`, or on cgroup v1 `1:name=systemd:/system.slice/…`.
		parts := strings.SplitN(strings.TrimRight(line, "\n"), ":", 3)
		if len(parts) != 3 || parts[1] != "" && parts[1] != "name=systemd" {
			continue
		}
		found := serviceUnit{}
		for part := range strings.SplitSeq(parts[2], "/") {
			switch {
			case strings.HasPrefix(part, "user@") && strings.HasSuffix(part, ".service"):
				found.user = true
			case strings.HasSuffix(part, ".service"):
				found.name = part
			}
		}
		if found.name != "" {
			return found, true
		}
	}
	return serviceUnit{}, false
}

// serviceHost is what the repair and `doctor` use of the machine. The zero value of each
// field is the real one.
type serviceHost struct {
	goos  string
	roots InstanceRoots
	// tool is the absolute path of a system program, "" when it is not installed.
	tool func(name string) string
	// run runs argv with env and returns what it printed.
	run func(ctx context.Context, env, argv []string) (stdout string, err error)
}

func (h serviceHost) withDefaults(home string) serviceHost {
	if h.goos == "" {
		h.goos = runtime.GOOS
	}
	if h.roots == (InstanceRoots{}) {
		h.roots = DefaultInstanceRoots(home)
	}
	if h.tool == nil {
		h.tool = systemTool
	}
	if h.run == nil {
		h.run = runServiceCommand
	}
	return h
}

// systemTool looks in the two system folders and not on PATH, which is the account's.
func systemTool(name string) string {
	for _, folder := range []string{"/usr/bin", "/bin"} {
		if info, err := os.Stat(filepath.Join(folder, name)); err == nil && info.Mode().IsRegular() {
			return filepath.Join(folder, name)
		}
	}
	return ""
}

// runServiceCommand gives a command 30 seconds, or what is left of ctx. ⚠ SUDO CANNOT BE ENDED
// BY THE ACCOUNT THAT STARTED IT: it runs as root, so a signal is refused and waiting for it has
// no end. One that hangs is left behind, and the answer is that it did not finish.
func runServiceCommand(ctx context.Context, env, argv []string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	command := exec.CommandContext(ctx, argv[0], argv[1:]...)
	command.Dir, command.Env, command.WaitDelay = "/", env, time.Second
	type answer struct {
		out string
		err error
	}
	answered := make(chan answer, 1)
	go func() {
		defer cancel()
		out, err := command.Output()
		var exited *exec.ExitError
		if errors.As(err, &exited) && len(exited.Stderr) > 0 {
			err = fmt.Errorf("%w: %s", err, strings.TrimSpace(string(exited.Stderr)))
		}
		answered <- answer{string(out), err}
	}()
	select {
	case done := <-answered:
		return done.out, done.err
	case <-ctx.Done():
	}
	select {
	case done := <-answered:
		return done.out, done.err
	case <-time.After(2 * time.Second):
		return "", fmt.Errorf("%s did not finish: %w", argv[0], ctx.Err())
	}
}

// serviceLook is what is in force for a unit and what this agent's drop-in should hold.
type serviceLook struct {
	// force is what systemd answers; a key it does not know (OOMPolicy before version 243)
	// is not there, and not needed there.
	force   map[string]string
	mainPID string
	// chosen are the operator's own values.
	chosen map[string]string
	// now and want are the keys our drop-in sets and should set.
	now, want []string
	// missing are the settings that are neither in force nor decided by the operator.
	missing []serviceSetting
}

// inForce is whether systemd uses both settings, as far as it knows them.
func (l serviceLook) inForce() bool {
	return !slices.ContainsFunc(serviceSettings, func(s serviceSetting) bool {
		value, known := l.force[s.key]
		return known && value != s.value
	})
}

func (l serviceLook) settled() bool { return len(l.missing) == 0 && slices.Equal(l.now, l.want) }

// look reads the unit. An error means it is not known how things are, so nothing is changed.
func (h serviceHost) look(ctx context.Context, unit serviceUnit) (serviceLook, error) {
	look := serviceLook{force: map[string]string{}, chosen: map[string]string{}}
	systemctl := h.tool("systemctl")
	if systemctl == "" {
		return look, errors.New("there is no systemctl")
	}
	argv := []string{systemctl}
	argv = append(argv, unit.systemctl("show", unit.name, "-p", "LoadState", "-p", "MainPID",
		"-p", "FragmentPath", "-p", "DropInPaths", "-p", "OOMPolicy", "-p", "KillMode")...)
	out, err := h.run(ctx, append(sys.ChildEnv(), "LC_ALL=C"), argv)
	if err != nil {
		return look, err
	}
	for line := range strings.Lines(out) {
		if key, value, ok := strings.Cut(strings.TrimRight(line, "\r\n"), "="); ok {
			look.force[key] = value
		}
	}
	if look.force["LoadState"] != "loaded" {
		return look, fmt.Errorf("systemd has not loaded %s", unit.name)
	}
	look.mainPID = look.force["MainPID"]

	ours, theirs := filepath.Join(unit.folder(h.roots), serviceDropIn), false
	if info, err := os.Lstat(ours); err == nil {
		text := []byte{}
		if info.Mode().IsRegular() {
			if text, err = os.ReadFile(ours); err != nil {
				return look, err
			}
		}
		var unchanged bool
		if look.now, unchanged = keysOfServiceText(string(text)); !unchanged || len(look.now) == 0 {
			// Somebody's own file under this name: edited, made with serviceCommand, or a
			// link that masks it. It is theirs, so there is nothing left to write.
			look.now, theirs = nil, true
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return look, err
	}
	for _, path := range append([]string{look.force["FragmentPath"]}, strings.Fields(look.force["DropInPaths"])...) {
		if path == "" || filepath.Clean(path) == ours && !theirs {
			continue
		}
		text, err := os.ReadFile(path)
		if err != nil {
			return look, err
		}
		for key, value := range serviceValues(string(text)) {
			look.chosen[key] = value
		}
	}
	if theirs {
		return look, nil
	}
	for _, setting := range serviceSettings {
		inForce, known := look.force[setting.key]
		chosen, isChosen := look.chosen[setting.key]
		have := slices.Contains(look.now, setting.key)
		switch {
		case isChosen && chosen != setting.value:
			// Left out, and taken out of our file when the operator decided afterwards.
		case have || !isChosen && known && inForce != setting.value:
			look.want = append(look.want, setting.key)
			if known && inForce != setting.value {
				look.missing = append(look.missing, setting)
			}
		}
	}
	return look, nil
}

// serviceValues is what a unit file sets in [Service], the last value of each key.
func serviceValues(text string) map[string]string {
	values := map[string]string{}
	section, continued := "", false
	for line := range strings.Lines(text) {
		line = strings.TrimSpace(line)
		if line == "" || line[0] == '#' || line[0] == ';' {
			continue
		}
		rest := continued
		continued = strings.HasSuffix(line, `\`)
		if rest {
			continue
		}
		if line[0] == '[' {
			section = line
		} else if key, value, ok := strings.Cut(line, "="); ok && section == "[Service]" {
			values[strings.TrimSpace(key)] = strings.TrimSpace(value)
		}
	}
	return values
}

// serviceRecord is what was tried, kept in the state directory for each unit.
type serviceRecord struct {
	Version string `json:"version"`
	// Keys are what the drop-in was to set.
	Keys   []string `json:"keys"`
	Reason string   `json:"reason,omitempty"`
}

func serviceRecordPath(stateDir string) string { return filepath.Join(stateDir, "service-repair.json") }

func (u serviceUnit) recordKey() string { return pick(u.user, "user/", "system/") + u.name }

// readServiceRecords is empty for a file that is not there or does not parse: what matters
// is that the next try is written down before it is made.
//
// ⚠ THE STATE FOLDER IS THE SERVICE ACCOUNT'S, AND `doctor` READS IT AS ROOT: a link
// there is not followed (readNoFollow), and reads as no record.
func readServiceRecords(stateDir string) map[string]serviceRecord {
	records := map[string]serviceRecord{}
	if data, _, err := readNoFollow(serviceRecordPath(stateDir)); err == nil && json.Unmarshal(data, &records) != nil || records == nil {
		records = map[string]serviceRecord{}
	}
	return records
}

func writeServiceRecord(stateDir string, unit serviceUnit, record serviceRecord) error {
	records := readServiceRecords(stateDir)
	records[unit.recordKey()] = record
	return state.WriteFilePrivate(serviceRecordPath(stateDir), prettyJSON(records))
}

// ServiceRepair puts the running agent's own service right, and says so when it cannot.
type ServiceRepair struct {
	// Off is the config file's `"serviceRepair": false`.
	Off    bool
	Logger *log.Logger

	host              serviceHost
	version, stateDir string
	launchLabel       string
	pid, uid          int
	cgroup            func() string
	groups            func() []string
	// proc is /proc.
	proc   string
	again  time.Duration
	notice atomic.Pointer[protocol.AgentDiagnostic]
}

// NewServiceRepair is the repair of this process's service.
func NewServiceRepair(off bool, version string, logger *log.Logger) *ServiceRepair {
	home, _ := os.UserHomeDir()
	return &ServiceRepair{
		Off: off, Logger: logger,
		host: serviceHost{}.withDefaults(home), version: version,
		stateDir:    state.ResolveDir(state.DirInput{Env: config.OSEnv()}),
		launchLabel: os.Getenv("XPC_SERVICE_NAME"),
		pid:         os.Getpid(), uid: os.Getuid(),
		cgroup: func() string { text, _ := config.ReadFileOrMissing("/proc/self/cgroup"); return text },
		groups: accountGroups,
		proc:   "/proc",
		again:  time.Minute,
	}
}

// Notices is the line for the host page: none, or why the service is as it is.
func (s *ServiceRepair) Notices() []protocol.AgentDiagnostic {
	if notice := s.notice.Load(); notice != nil {
		return []protocol.AgentDiagnostic{*notice}
	}
	return nil
}

// Run puts the service right once. While that could not be done it reads the service again
// now and then, so the notice goes when a person has done it.
func (s *ServiceRepair) Run(ctx context.Context) {
	if s.host.goos == "darwin" {
		if why := s.repairLaunchd(ctx); why != "" {
			s.Logger.Warn(why)
		}
		if notice := s.notice.Load(); notice != nil {
			s.Logger.Warn(notice.Message)
		}
		return
	}
	unit, reason := s.start(ctx)
	for s.notice.Load() != nil {
		select {
		case <-ctx.Done():
			return
		case <-time.After(s.again):
		}
		if now, err := s.host.look(ctx, unit); err == nil || now.inForce() && len(now.force) > 0 {
			s.tell(unit, now, reason)
		}
	}
}

// start makes the try, on a host and under a service where there is one to make.
func (s *ServiceRepair) start(ctx context.Context) (unit serviceUnit, reason string) {
	if s.Off || s.host.goos != "linux" {
		return unit, ""
	}
	unit, ok := unitOfProcess(s.cgroup())
	if !ok {
		return unit, ""
	}
	look, reason, _ := s.repair(ctx, unit, false)
	s.tell(unit, look, reason)
	return unit, reason
}

func (s *ServiceRepair) tell(unit serviceUnit, look serviceLook, reason string) {
	if len(look.missing) == 0 || reason == "" {
		s.notice.Store(nil)
		return
	}
	s.notice.Store(&protocol.AgentDiagnostic{Level: protocol.DiagnosticWarn, Code: collect.CodeServicePrefix + reason, Message: serviceMessage(unit, look.missing, repairReasons[reason])})
}

// repair makes the one try, or with again set another one. reason is why a setting is still
// missing, "" when none is or when it is not this agent's to change, and err what went wrong.
func (s *ServiceRepair) repair(ctx context.Context, unit serviceUnit, again bool) (look serviceLook, reason string, err error) {
	look, err = s.host.look(ctx, unit)
	// ⚠ THE CGROUP ALONE DOES NOT SAY THIS IS THE SERVICE: a shell in a terminal of this host
	// is in it too, and so is an agent somebody starts there to try something out.
	if err != nil || look.mainPID != fmt.Sprint(s.pid) {
		if err != nil {
			s.Logger.Info("Left the service settings as they are", log.F("unit", unit.name), log.F("error", err))
		}
		return serviceLook{}, "", err
	}
	if look.settled() {
		return look, "", nil
	}
	before := readServiceRecords(s.stateDir)[unit.recordKey()]
	if !again && before.Version == s.version && (before.Reason != "" || slices.Equal(before.Keys, look.want)) {
		if before.Reason == "" {
			before.Reason = repairNotApplied
		}
		return look, before.Reason, nil
	}
	// Written down first: a try that ends the agent, or that nothing could be written about,
	// must not be made again at every start.
	record := serviceRecord{Version: s.version, Keys: look.want, Reason: repairFailed}
	if err := writeServiceRecord(s.stateDir, unit, record); err != nil {
		s.Logger.Warn("Left the service settings as they are: the state directory cannot be written", log.F("unit", unit.name), log.F("error", err))
		return look, repairFailed, err
	}
	record.Reason, err = s.put(ctx, unit, serviceText(look.want))
	// What counts is what systemd answers now, not that a file was written.
	now, lookErr := s.host.look(ctx, unit)
	if lookErr == nil {
		look = now
	} else if err == nil {
		err = lookErr
	}
	if look.settled() {
		record.Reason = ""
	} else if record.Reason == "" {
		record.Reason = repairNotApplied
	}
	if writeErr := writeServiceRecord(s.stateDir, unit, record); writeErr != nil && err == nil {
		err = writeErr
	}
	fields := []log.Field{log.F("unit", unit.name), log.F("OOMPolicy", look.force["OOMPolicy"]), log.F("KillMode", look.force["KillMode"])}
	if record.Reason == "" {
		s.Logger.Info("Service settings put right", fields...)
	} else {
		s.Logger.Warn("Service settings could not be put right", append(fields, log.F("reason", record.Reason), log.F("error", err))...)
	}
	return look, record.Reason, err
}

// put writes the drop-in, or deletes it when text is "", and has systemd read it.
func (s *ServiceRepair) put(ctx context.Context, unit serviceUnit, text string) (reason string, err error) {
	if unit.user || s.uid == 0 {
		if err := putServiceFile(unit.folder(s.host.roots), text); err != nil {
			return repairFailed, err
		}
		argv := append([]string{s.host.tool("systemctl")}, unit.systemctl("daemon-reload")...)
		if _, err := s.host.run(ctx, append(sys.ChildEnv(), "LC_ALL=C"), argv); err != nil {
			return repairFailed, err
		}
		return "", nil
	}
	sudo := s.host.tool("sudo")
	if sudo == "" {
		return repairNoSudo, nil
	}
	if !slices.ContainsFunc(s.groups(), func(group string) bool { return slices.Contains([]string{"sudo", "wheel", "admin"}, group) }) {
		return repairNotAdmin, nil
	}
	argv, err := s.host.sudoCommand(sudo, unit, text)
	if err != nil {
		return repairFailed, err
	}
	out, err := s.host.run(ctx, []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL=C"}, argv)
	// The script's first line says sudo let it run. Without it, sudo refused: its exit code
	// is the one a command may have, and its message is in the host's language.
	if !strings.HasPrefix(out, "started\n") {
		return repairRefused, err
	}
	if err != nil {
		return repairFailed, err
	}
	return "", nil
}

// serviceScript is what root runs: $1 the drop-in folder, $2 systemctl, $3 the file's text.
// The file is written beside and renamed, so systemd never reads half of one, and a name
// that does not end in .conf is not read at all.
const serviceScript = `set -eu
echo started
umask 022
file=$1/` + serviceDropIn + `
new=$1/.` + serviceDropIn + `.new
if [ -n "$3" ]; then
  mkdir -p "$1"
  trap 'rm -f "$new"' EXIT
  trap 'exit 1' HUP INT TERM
  printf %s "$3" >"$new"
  mv -f "$new" "$file"
else
  rm -f "$file"
fi
"$2" daemon-reload
`

// sudoCommand is the only command this agent runs as root. Its parts are constants, the
// paths of two system programs and the unit's name, which is checked.
func (h serviceHost) sudoCommand(sudo string, unit serviceUnit, text string) ([]string, error) {
	if unit.user || !serviceName.MatchString(unit.name) {
		return nil, fmt.Errorf("%q is not a system service", unit.name)
	}
	if _, known := keysOfServiceText(text); !known {
		return nil, errors.New("not a text of this agent")
	}
	return []string{sudo, "-n", "--", "/bin/sh", "-c", serviceScript, "pdmux-agent", unit.folder(h.roots), h.tool("systemctl"), text}, nil
}

// putServiceFile is serviceScript's file work for an agent that may do it itself.
func putServiceFile(folder, text string) error {
	path := filepath.Join(folder, serviceDropIn)
	if text == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		return nil
	}
	if err := mkdirAll(folder, unitDirMode, false); err != nil {
		return err
	}
	return writeFile(path, text, unitMode, FileOwner{})
}

// accountGroups are the names of the groups the system lists this account in.
func accountGroups() []string {
	account, err := user.Current()
	if err != nil {
		return nil
	}
	ids, err := account.GroupIds()
	if err != nil {
		return nil
	}
	var names []string
	for _, id := range ids {
		if group, err := user.LookupGroupId(id); err == nil {
			names = append(names, group.Name)
		}
	}
	return names
}

// serviceMessage says what the missing settings cost, why they are missing, and which they
// are. The host page reads the unit and the settings back out of the last sentence.
func serviceMessage(unit serviceUnit, missing []serviceSetting, why string) string {
	var costs, names []string
	for _, setting := range missing {
		costs = append(costs, map[string]string{
			"OOMPolicy": "a program that runs out of memory stops the agent",
			"KillMode":  "a restart of the agent ends the programs in its terminals",
		}[setting.key])
		names = append(names, setting.String())
	}
	cost := strings.Join(costs, ", and ")
	return fmt.Sprintf("%s%s. %s. %s needs %s.", strings.ToUpper(cost[:1]), cost[1:], why, unit.name, strings.Join(names, " and "))
}

// serviceCommand is the one command a person can run instead.
func serviceCommand(unit serviceUnit, missing []serviceSetting) string {
	lines := ""
	for _, setting := range missing {
		lines += setting.String() + `\n`
	}
	folder, shell, systemctl := "/etc/systemd/system/"+unit.name+".d", "sudo sh", "systemctl"
	if unit.user {
		folder, shell, systemctl = "~/.config/systemd/user/"+unit.name+".d", "sh", "systemctl --user"
	}
	return fmt.Sprintf(`%s -c 'umask 022; mkdir -p %s && printf "[Service]\n%s" > %s/%s && %s daemon-reload'`, shell, folder, lines, folder, serviceDropIn, systemctl)
}

// doctorService is doctor's line about the service that starts this config's agent; ok is
// false when there is none that systemd or launchd runs.
func (h serviceHost) doctorService(ctx context.Context, installed []Instance, configPath string, off bool) (check Check, ok bool) {
	platform := map[string]Platform{"linux": PlatformSystemd, "darwin": PlatformLaunchd}[h.goos]
	at := slices.IndexFunc(installed, func(row Instance) bool {
		return row.Platform == platform && row.UnitPath != "" && row.ConfigPath != "" && row.ConfigPath == configPath
	})
	if platform == "" || at < 0 {
		return Check{}, false
	}
	if platform == PlatformLaunchd {
		return h.doctorLaunchd(ctx, installed[at], off), true
	}
	unit := serviceUnit{name: filepath.Base(installed[at].UnitPath), user: installed[at].User}
	check = Check{Name: "service", OK: true}
	look, err := h.look(ctx, unit)
	if err != nil {
		check.Detail = fmt.Sprintf("the settings of %s are not known: %v", unit.name, err)
		return check, true
	}
	if len(look.missing) == 0 {
		var said []string
		for _, setting := range serviceSettings {
			if value, known := look.force[setting.key]; known {
				_, chosen := look.chosen[setting.key]
				said = append(said, serviceSetting{setting.key, value}.String()+pick(chosen && value != setting.value, " (set on this host)", ""))
			}
		}
		check.Detail = unit.name + ": " + strings.Join(said, ", ")
		return check, true
	}
	record := readServiceRecords(installed[at].StateDir)[unit.recordKey()]
	why := repairReasons[record.Reason]
	switch {
	case off:
		why = `The agent leaves it alone: the config file's "serviceRepair" is false`
	case record.Version != AgentVersion:
		why = "The agent tries to change that once when it starts"
	case why == "":
		why = repairReasons[repairNotApplied]
	}
	check.Warn = !off
	command := serviceCommand(unit, look.missing)
	if record.Reason == repairNoSudo {
		check.Detail = serviceMessage(unit, look.missing, why) + " To do it yourself, as root: " + strings.TrimPrefix(command, "sudo ")
	} else {
		check.Detail = serviceMessage(unit, look.missing, why) + " To do it yourself: " + command
	}
	return check, true
}
