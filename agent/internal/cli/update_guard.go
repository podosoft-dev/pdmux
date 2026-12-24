package cli

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/jobs"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/update"
)

// An update replaces the binary and ends the agent, and systemd starts the new one. On a unit
// without KillMode=process that end takes every tmux server, session engine and detached job with
// it. The new agent repairs the unit when it starts, which is too late for this one restart, and the agent
// that is updating may be a version that knows nothing of any of it.
//
// What every version does is run the new binary before the swap, as `verify` (internal/update,
// verify.go), and keep the old one when that fails. So the new binary has the service put right
// then, and fails that run where sessions or jobs would end and it cannot.

// guardTime is for all of this. The agent that waits gives the run 60 seconds, and the
// connection may have had 8 of them.
const guardTime = 40 * time.Second

// updateLine is how much of the first line of a failed run an agent passes on, in bytes.
const updateLine = 300

// Why a service that would end its sessions was not put right, besides repairReasons.
const (
	repairOff     = "off"
	repairUnknown = "not_known"
	// repairNotOurs is a service whose name is none of the installer's: somebody wrote it, and
	// what it lacks is theirs to add.
	repairNotOurs = "not_ours"
)

// isUpdateRun is whether an agent that is updating asks for this connection.
func isUpdateRun(wsURL string) bool {
	parsed, err := url.Parse(wsURL)
	return err == nil && parsed.Query().Get(update.VerifyModeParam) == update.VerifyMode
}

// serviceConfigRefusal is why the build that an update installs would not start as this host's
// service starts it, "" when it would or when that is not known.
//
// ⚠ THE --config OF THIS RUN IS NOT THE SERVICE'S. An update passes the file the old agent read,
// and an older one went on past a missing file to another. What the service gives is on the
// command line of the agent that is updating, which started this process, and in the environment,
// which it passed on. PDMUX_CONFIG alone says nothing: a --config beside it wins.
//
// Where that command line cannot be read, as on Windows, nothing is refused: a build that does
// not start there is taken back after a few starts (update.Refused).
func serviceConfigRefusal(deps Deps) string {
	argv := deps.ParentArgs()
	if len(argv) < 2 {
		return ""
	}
	service := Parse(argv[1:])
	if service.Command != CommandRun {
		return ""
	}
	resolved := resolve(service, deps)
	if resolved.NamedError == "" {
		return ""
	}
	return fmt.Sprintf("Refusing to verify: this agent would not start, %s names a file it cannot use: %s",
		pick(service.Config != "", "--config", config.EnvConfig), resolved.NamedError)
}

func parentArgs() []string {
	table, ok := activity.Snapshot()
	if !ok {
		return nil
	}
	return table.Argv(os.Getppid())
}

// NewUpdateGuard is the repair of the service of the agent that started this process.
func NewUpdateGuard(off bool) *ServiceRepair {
	guard := NewServiceRepair(off, AgentVersion, log.Silent())
	guard.pid = os.Getppid()
	return guard
}

// KeepSessions makes sure that the restart after an update leaves this host's sessions and
// detached jobs running. It returns why the update must not go on, "" when it may: they stay,
// there are none, an operator decided it, or the agent that started this is not a service of
// systemd. The name of that service does not matter: its end is the same.
func (s *ServiceRepair) KeepSessions(ctx context.Context) string {
	if s.host.goos != "linux" {
		return ""
	}
	own := s.cgroup()
	unit, ok := anyUnitOfProcess(own)
	if !ok {
		return ""
	}
	_, ours := unitOfProcess(own)
	ctx, cancel := context.WithTimeout(ctx, guardTime)
	defer cancel()
	look, err := s.host.look(ctx, unit)
	// An agent somebody started in a terminal is in this cgroup too, and is not the service:
	// tmux, a desktop's terminal or another agent may be.
	if look.mainPID != "" && look.mainPID != fmt.Sprint(s.pid) {
		return ""
	}
	if look.keepsSessions() {
		return ""
	}
	reason := repairUnknown
	switch {
	case !ours:
		reason = repairNotOurs
	case err != nil:
	case s.Off:
		reason = repairOff
	default:
		// Asked again whatever the last try said: this runs when somebody updates, not at
		// every start.
		look, reason, err = s.repair(ctx, unit, true)
		if look.keepsSessions() {
			return ""
		}
		if reason == "" && err != nil {
			reason = repairUnknown
		}
	}
	sessions, running := openIn(s.proc, unitPath(own, unit.name))
	if !sessions && !running {
		return ""
	}
	return updateRefusal(unit, look.missing, reason, err, sessions, running)
}

// keepsSessions is whether a stop of the service leaves what its terminals run, or an operator
// decided that it does not. What counts is what systemd has in memory, not a file.
func (l serviceLook) keepsSessions() bool {
	keeps := func(mode string) bool { return mode == "process" || mode == "none" }
	chosen, isChosen := l.chosen["KillMode"]
	return keeps(l.force["KillMode"]) || isChosen && !keeps(chosen)
}

// updateRefusal is the one line an agent passes on to the server. The host page reads the
// reason's code, the unit and the settings out of it (apps/web, service-words.ts). It names all
// that are missing: a person runs one command, and the file it writes is theirs from then on.
func updateRefusal(unit serviceUnit, missing []serviceSetting, reason string, err error, sessions, running bool) string {
	why := repairReasons[reason]
	switch reason {
	case repairOff:
		why = `The config file's "serviceRepair" is false`
	case repairUnknown:
		why = "The settings of the service cannot be read"
	case repairFailed:
		why = "The agent tried to change that and failed"
	case repairNotOurs:
		why = "pdmux did not install this service and " + pick(err == nil, "does not change it", "cannot read its settings")
	case "", repairNotApplied:
		reason, why = repairNotApplied, "systemd does not use that setting now"
	}
	ends := "the sessions that are open"
	switch {
	case sessions && running:
		ends += " and the jobs that run"
	case running:
		ends = "the jobs that run"
	}
	head := "This update would end " + ends + " on this host (service." + reason + "). " + why
	needs := "KillMode=process"
	if slices.ContainsFunc(missing, func(s serviceSetting) bool { return s.key == "OOMPolicy" }) {
		needs = "OOMPolicy=continue and " + needs
	}
	tail := ". " + unit.name + pick(unit.user, " (--user)", "") + " needs " + needs + "."
	if reason == repairNotOurs {
		tail = notOursTail(unit, updateLine-len(head))
	}
	if err != nil && (reason == repairFailed || reason == repairUnknown || reason == repairNotOurs) {
		if said := cutBytes(strings.Join(strings.Fields(err.Error()), " "), updateLine-len(head)-len(tail)-2); said != "" {
			head += ": " + said
		}
	}
	return head + tail
}

// notOursTail is the end of that line for a service somebody else named, in limit bytes: the command
// that opens it, where its name may be in one and there is room, and the setting it needs.
func notOursTail(unit serviceUnit, limit int) string {
	const needs = " needs KillMode=process."
	if serviceName.MatchString(unit.name) {
		named := ". " + unit.name + pick(unit.user, " (--user)", "") + needs
		command := `. Open it with "` + pick(unit.user, "systemctl --user", "sudo systemctl") + " edit " + unit.name + `"`
		for _, tail := range []string{command + named, named} {
			if len(tail) <= limit {
				return tail
			}
		}
	}
	return ". That service" + needs
}

// cutBytes is the start of text in at most limit bytes, without half of a character.
func cutBytes(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	limit = max(limit, 0)
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit]
}

// unitPath is the part of a /proc/<pid>/cgroup that names the unit, "" when the process is in
// another. A process in a folder below the unit's has the same.
func unitPath(cgroup, unit string) string {
	for line := range strings.Lines(cgroup) {
		parts := strings.SplitN(strings.TrimRight(line, "\n"), ":", 3)
		if len(parts) != 3 {
			continue
		}
		if before, _, found := strings.Cut(parts[2]+"/", "/"+unit+"/"); found {
			return before + "/" + unit
		}
	}
	return ""
}

// openIn is what runs in the unit of path and would end with it: sessions is whether a tmux
// server, or a session engine that has a program, does, and running whether a detached job
// (internal/jobs) does, whichever agent it is of. They are read from proc and not asked: a
// tmux server may be on any socket, and an engine of any version.
func openIn(proc, path string) (sessions, running bool) {
	unit := path[strings.LastIndexByte(path, '/')+1:]
	entries, _ := os.ReadDir(proc)
	parents, engines, unnamed := map[string]string{}, []string{}, []string{}
	for _, entry := range entries {
		pid := entry.Name()
		read := func(file string) string {
			text, _ := os.ReadFile(filepath.Join(proc, pid, file))
			return string(text)
		}
		if pid[0] < '0' || pid[0] > '9' || unitPath(read("cgroup"), unit) != path {
			continue
		}
		// `4100 (tmux: server) S 1 …`: a name may hold anything, so its end is the last one.
		stat := read("stat")
		open, end := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
		if open < 0 || end < open {
			continue
		}
		name, rest := stat[open+1:end], strings.Fields(stat[end+1:])
		if len(rest) < 2 || rest[0] == "Z" {
			continue
		}
		parents[pid] = rest[1]
		sessions = sessions || strings.HasPrefix(name, "tmux: server")
		if name == "tmux" {
			unnamed = append(unnamed, pid)
		}
		// `<engine> session serve --root <folder>`, and `<agent> job <folder>` beside each job, as
		// the agent starts them.
		argv := strings.Split(read("cmdline"), "\x00")
		if len(argv) > 2 && argv[1] == "session" && argv[2] == "serve" {
			engines = append(engines, pid)
		}
		running = running || jobs.IsSupervisor(argv)
	}
	for _, pid := range unnamed {
		// An old tmux has one name for both. The agent starts a client, a server has left it.
		if _, inUnit := parents[parents[pid]]; !inUnit {
			sessions = true
		}
	}
	for _, parent := range parents {
		if slices.Contains(engines, parent) {
			sessions = true
		}
	}
	return sessions, running
}
