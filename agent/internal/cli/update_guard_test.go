//go:build unix

package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/update"
)

// program is one process of the lab's host.
type program struct {
	pid, parent int
	name        string
	argv        []string
	// cgroup is "" for the service's own.
	cgroup string
}

// What a host with one tmux session and one built-in session runs (measured 2026-12-16): the
// tmux server has left the agent, the engine is its child, and both are in its cgroup.
var (
	tmuxServer = program{pid: 1231, parent: 1, name: "tmux: server", argv: []string{"/usr/bin/tmux", "new", "-A", "-s", "work"}}
	tmuxClient = program{pid: 1230, parent: 4242, name: "tmux: client", argv: []string{"/usr/bin/tmux", "new", "-A", "-s", "work"}}
	engine     = program{pid: 1246, parent: 4242, name: "pdmux-agent", argv: []string{"/var/lib/pdmux/sessions/1/engines/2/pdmux-agent", "session", "serve", "--root", "/x"}}
	// A detached job whose agent went on: its supervisor, and its command in a session of its own.
	jobSupervisor = program{pid: 1260, parent: 1, name: "pdmux-agent", argv: []string{"/opt/pdmux/bin/pdmux-agent", "job", "/var/lib/pdmux/jobs/0b0b0b0b-0000-4000-8000-000000000001/8c6f1c5e-63a5-4c1c-9f0e-2b1f0a7d9e11"}}
	jobCommand    = program{pid: 1261, parent: 1260, name: "claude", argv: []string{"claude", "-p"}}

	engineShell = program{pid: 1255, parent: 1246, name: "bash", argv: []string{"-bash"}}
)

// runs writes the lab's /proc.
func (l *serviceLab) runs(programs ...program) string {
	l.t.Helper()
	proc := l.t.TempDir()
	own := l.agent("").cgroup()
	for _, p := range append(programs, program{pid: 4242, parent: 1, name: "pdmux-agent", argv: []string{"/opt/pdmux/bin/pdmux-agent", "run"}}) {
		folder := filepath.Join(proc, fmt.Sprint(p.pid))
		writeFileAt(l.t, filepath.Join(folder, "cgroup"), pick(p.cgroup == "", own, p.cgroup), 0o644)
		writeFileAt(l.t, filepath.Join(folder, "stat"), fmt.Sprintf("%d (%s) S %d %d %d 0 -1 4194560 0", p.pid, p.name, p.parent, p.pid, p.pid), 0o644)
		writeFileAt(l.t, filepath.Join(folder, "cmdline"), strings.Join(p.argv, "\x00")+"\x00", 0o644)
	}
	writeFileAt(l.t, filepath.Join(proc, "uptime"), "1 1\n", 0o644)
	return proc
}

// tryUpdate runs the new binary as an agent that updates does (`execVerify`, the same since
// 0.1.2): these arguments, the token in the environment. said is what that agent passes on.
func (l *serviceLab) tryUpdate(proc string, config map[string]any, change func(guard *ServiceRepair)) (code int, said string) {
	l.t.Helper()
	h := newHarness(l.t)
	path := filepath.Join(h.home, "agent.json")
	if config == nil {
		config = map[string]any{}
	}
	config["server"] = "https://pdmux.example.com"
	text, _ := json.Marshal(config)
	writeFileAt(l.t, path, string(text), 0o600)
	h.deps.Env["PDMUX_TOKEN"] = commandToken
	h.deps.UpdateGuard = func(off bool) *ServiceRepair {
		guard := l.agent(AgentVersion)
		guard.Off, guard.proc = off, proc
		if change != nil {
			change(guard)
		}
		return guard
	}
	url, err := update.VerifyURL("wss://pdmux.example.com/agent/ws")
	if err != nil {
		l.t.Fatal(err)
	}
	code = h.run("verify", "--server", url, "--config", path)
	if code == 0 {
		return code, ""
	}
	if h.stdout.String() != "" {
		l.t.Fatalf("prints %q as well", h.stdout.String())
	}
	first, rest, _ := strings.Cut(h.stderr.String(), "\n")
	if rest != "" || len(first) > 300 || !utf8.ValidString(first) {
		l.t.Fatalf("an agent passes on one line of 300 bytes, this has %d and then %q:\n%s", len(first), rest, first)
	}
	return code, first
}

func TestUpdateGuard(t *testing.T) {
	t.Run("[TC-PDAGENT-483][TC-PDAGENT-484] the new binary has the service keep its sessions before it is put in place", func(t *testing.T) {
		for _, c := range []struct {
			name string
			unit serviceUnit
			uid  int
		}{{"root", systemAgent, 0}, {"a user's service", userAgent, 1000}, {"sudo without a password", systemAgent, 1000}} {
			lab := newServiceLab(t, c.unit, c.uid)
			lab.wantForce("stop", "control-group")
			code, said := lab.tryUpdate(lab.runs(tmuxServer, engine, engineShell), nil, nil)
			if code != 0 {
				t.Fatalf("%s: exit %d, %s", c.name, code, said)
			}
			// What systemd has in memory, and by one change that restarts nothing.
			lab.wantForce("continue", "process")
			if changes := lab.changes(); len(changes) != 1 || changes[0][0] == lab.tool("systemctl") && changes[0][len(changes[0])-1] != "daemon-reload" {
				t.Fatalf("%s: ran %v", c.name, changes)
			}
			// The new agent finds it done when it starts.
			if repair, changes := lab.start(AgentVersion); len(changes) != 0 || repair.Notices() != nil {
				t.Fatalf("%s: the next start ran %v and says %v", c.name, changes, repair.Notices())
			}
		}
	})

	t.Run("[TC-PDAGENT-485] where that cannot be done and sessions are open, the run fails and says why and what to do", func(t *testing.T) {
		for _, c := range []struct {
			name, reason, why string
			unit              serviceUnit
			change            func(lab *serviceLab)
		}{
			{"sudo asks", repairRefused, "sudo asks for a password", systemAgent, func(lab *serviceLab) { lab.sudo = "password" }},
			{"not an administrator", repairNotAdmin, "in none of the groups", systemAgent, func(lab *serviceLab) { lab.groups = []string{"dev"} }},
			{"no sudo", repairNoSudo, "has no sudo", systemAgent, func(lab *serviceLab) { lab.missing = []string{"sudo"} }},
			{"systemd does not read it", repairFailed, "failed: Failed to reload daemon", userAgent, func(lab *serviceLab) { lab.write(filepath.Join(lab.home, "no-reload"), "") }},
			{"systemd does not answer", repairUnknown, "cannot be read: there is no systemctl", systemAgent, func(lab *serviceLab) { lab.missing = []string{"systemctl"} }},
			{"written and not read", repairNotApplied, "does not use that setting now", systemAgent, func(lab *serviceLab) {
				lab.write(lab.unitPath(), strings.Replace(oldUnit, "Restart=always", "OOMPolicy=continue\nKillMode=process", 1))
			}},
		} {
			lab := newServiceLab(t, c.unit, 1000)
			c.change(lab)
			for _, sessions := range [][]program{{tmuxServer}, {engine, engineShell}} {
				code, said := lab.tryUpdate(lab.runs(append(sessions, tmuxClient)...), nil, nil)
				// All that is missing, so that one command is enough; where it is not known, or
				// in a file already, what keeps the sessions.
				both := c.reason != repairUnknown && c.reason != repairNotApplied
				want := c.unit.name + pick(c.unit.user, " (--user)", "") + " needs " + pick(both, "OOMPolicy=continue and ", "") + "KillMode=process."
				if code != exitFailed || !strings.Contains(said, "(service."+c.reason+")") || !strings.Contains(said, c.why) || !strings.HasSuffix(said, want) {
					t.Fatalf("%s: exit %d, %s", c.name, code, said)
				}
				lab.wantForce("stop", "control-group")
			}
			// The old agent goes on, and so does the host that has nothing to lose.
			if code, said := lab.tryUpdate(lab.runs(engine, tmuxClient), nil, nil); code != 0 {
				t.Fatalf("%s: without a session, exit %d, %s", c.name, code, said)
			}
		}
	})

	t.Run("[TC-PDAGENT-485] the next update goes on once a person did it, or let sudo do it", func(t *testing.T) {
		for _, letSudo := range []bool{false, true} {
			lab := newServiceLab(t, systemAgent, 1000)
			lab.sudo = "password"
			proc := lab.runs(tmuxServer)
			if code, _ := lab.tryUpdate(proc, nil, nil); code != exitFailed {
				t.Fatalf("exit %d", code)
			}
			if letSudo {
				lab.sudo = ""
			} else {
				lab.lock(0o755)
				command := strings.NewReplacer("sudo sh", "sh", "/etc/systemd/system", lab.roots.SystemSystemd, "systemctl", lab.tool("systemctl")).
					Replace(serviceCommand(systemAgent, serviceSettings))
				if out, err := exec.Command("/bin/sh", "-c", command).CombinedOutput(); err != nil {
					t.Fatalf("%s: %v %s", command, err, out)
				}
				lab.reload()
				lab.lock(0o555)
				lab.wantForce("continue", "process")
			}
			if code, said := lab.tryUpdate(proc, nil, nil); code != 0 || lab.force["KillMode"] != "process" {
				t.Fatalf("exit %d, %s, in force %v", code, said, lab.force)
			}
		}
	})

	t.Run("[TC-PDAGENT-485] what went wrong is cut to what an agent passes on, at a whole character", func(t *testing.T) {
		long := serviceUnit{name: "pdmux-agent-abcdefghijklmnop.service", user: true}
		for _, reason := range append(slices.Collect(maps.Keys(repairReasons)), repairOff, repairUnknown, repairFailed, repairNotApplied) {
			for _, ends := range [][2]bool{{true, false}, {false, true}, {true, true}} {
				if line := updateRefusal(long, serviceSettings, reason, nil, ends[0], ends[1]); len(line) > updateLine {
					t.Fatalf("%d bytes: %s", len(line), line)
				}
			}
		}
		for pad := range 4 {
			line := updateRefusal(long, serviceSettings, repairFailed, errors.New(strings.Repeat("a", pad)+strings.Repeat("\U0001F600", 200)), true, false)
			if len(line) > updateLine || len(line) < updateLine-4 || !utf8.ValidString(line) || !strings.HasSuffix(line, "\U0001F600. "+long.name+" (--user) needs OOMPolicy=continue and KillMode=process.") {
				t.Fatalf("%d bytes: %s", len(line), line)
			}
		}
	})

	t.Run("[TC-PDAGENT-535] a job that runs is kept as an open session is, and the reason names it", func(t *testing.T) {
		// As the host page reads the line (apps/web, service-words.ts).
		reads := regexp.MustCompile(`^This update would end ([a-z ]+) on this host \(service\.([a-z_]{1,32})\)\. .* (pdmux-agent(?:-[a-z0-9][a-z0-9-]{0,15})?\.service)( \(--user\))? needs ((?:OOMPolicy=continue and )?KillMode=process)\.$`)
		for _, c := range []struct {
			name, ends string
			programs   []program
		}{
			{"a job", "the jobs that run", []program{jobSupervisor, jobCommand}},
			{"a job and a session", "the sessions that are open and the jobs that run", []program{jobSupervisor, jobCommand, tmuxServer}},
			{"a session", "the sessions that are open", []program{tmuxServer}},
		} {
			lab := newServiceLab(t, systemAgent, 1000)
			lab.sudo = "password"
			code, said := lab.tryUpdate(lab.runs(c.programs...), nil, nil)
			if got := reads.FindStringSubmatch(said); code != exitFailed || got == nil || got[1] != c.ends || got[2] != repairRefused {
				t.Errorf("%s: exit %d, %s", c.name, code, said)
			}
			// Where the setting can be put right, it is, and the job lives through the update.
			lab = newServiceLab(t, systemAgent, 0)
			if code, said := lab.tryUpdate(lab.runs(c.programs...), nil, nil); code != 0 {
				t.Errorf("%s: exit %d, %s", c.name, code, said)
			}
			lab.wantForce("continue", "process")
			// And where it is right already nothing is done.
			lab = newServiceLab(t, systemAgent, 1000)
			lab.write(lab.unitPath(), strings.Replace(oldUnit, "Restart=always", "KillMode=process", 1))
			lab.reload()
			if code, said := lab.tryUpdate(lab.runs(c.programs...), nil, nil); code != 0 || len(lab.changes()) != 0 {
				t.Errorf("%s, with the setting: exit %d, %s, ran %v", c.name, code, said, lab.changes())
			}
		}
	})

	t.Run("[TC-PDAGENT-486] a host with nothing to lose, an operator's own choice and an agent that is no service update as before", func(t *testing.T) {
		both := []program{tmuxServer, engine, engineShell}
		elsewhere := tmuxServer
		elsewhere.cgroup = "0::/user.slice/user-1000.slice/session-4.scope\n"
		another := tmuxServer
		another.cgroup = "0::/system.slice/pdmux-agent-dev.service\n"
		for _, c := range []struct {
			name     string
			programs []program
			lab      func(lab *serviceLab)
			guard    func(guard *ServiceRepair)
			silent   bool
		}{
			{name: "no session", programs: []program{engine, tmuxClient}},
			{name: "a session of somebody's own", programs: []program{elsewhere, another}},
			{name: "the operator chose", programs: both, lab: func(lab *serviceLab) {
				lab.write(lab.dropIn("override.conf"), "[Service]\nKillMode=mixed\n")
				lab.reload()
			}},
			{name: "the operator chose in the file of this name", programs: both, lab: func(lab *serviceLab) {
				lab.write(lab.dropIn(serviceDropIn), "[Service]\nKillMode=control-group\n")
				lab.reload()
			}},
			{name: "another agent than the service's", programs: both, guard: func(guard *ServiceRepair) { guard.pid = 77 }},
			{name: "not under systemd", programs: both, guard: func(guard *ServiceRepair) {
				guard.cgroup = func() string { return "0::/user.slice/user-1000.slice/session-4.scope\n" }
			}, silent: true},
			{name: "macOS", programs: both, guard: func(guard *ServiceRepair) { guard.host.goos = "darwin" }, silent: true},
			{name: "Windows", programs: both, guard: func(guard *ServiceRepair) { guard.host.goos = "windows" }, silent: true},
		} {
			lab := newServiceLab(t, systemAgent, 1000)
			lab.sudo = "password"
			if c.lab != nil {
				c.lab(lab)
			}
			code, said := lab.tryUpdate(lab.runs(c.programs...), nil, c.guard)
			if code != 0 || c.silent && len(lab.calls) != 0 {
				t.Fatalf("%s: exit %d, %s, ran %v", c.name, code, said, lab.calls)
			}
		}
	})

	// Services that the installer names in no way: written by somebody, renamed, or a template's.
	foreign := []serviceUnit{{name: "my-pdmux.service"}, {name: "pdmux-agent-Office.service"}, {name: "pdmux@office.service", user: true}}
	// As the server reads the line (apps/api, agent-auto-update.service.ts), so that a host that keeps its
	// sessions is not counted against the build.
	server := regexp.MustCompile(`\(service\.[a-z_]+\)\. .* needs (?:OOMPolicy=continue and )?KillMode=process\.$`)

	t.Run("[TC-PDAGENT-540] a service of any name is not updated over what would end with it, and the reason says what to set", func(t *testing.T) {
		for _, unit := range foreign {
			for _, c := range []struct {
				ends     string
				programs []program
			}{
				{"the sessions that are open", []program{tmuxServer}},
				{"the sessions that are open", []program{engine, engineShell}},
				{"the jobs that run", []program{jobSupervisor, jobCommand}},
				{"the sessions that are open and the jobs that run", []program{tmuxServer, jobSupervisor, jobCommand}},
			} {
				lab := newServiceLab(t, unit, 1000)
				proc := lab.runs(c.programs...)
				code, said := lab.tryUpdate(proc, nil, nil)
				edit := pick(unit.user, "systemctl --user", "sudo systemctl") + " edit " + unit.name
				want := "This update would end " + c.ends + " on this host (service.not_ours). pdmux did not install this service and does not change it. " +
					`Open it with "` + edit + `". ` + unit.name + pick(unit.user, " (--user)", "") + " needs KillMode=process."
				if code != exitFailed || said != want || !server.MatchString(said) {
					t.Fatalf("exit %d\n%s, want\n%s", code, said, want)
				}
				// What systemctl edit makes, and it is read.
				lab.write(lab.dropIn("override.conf"), "[Service]\nKillMode=process\n")
				lab.reload()
				if code, said := lab.tryUpdate(proc, nil, nil); code != 0 || len(lab.changes()) != 0 {
					t.Fatalf("%s, with the setting: exit %d, %s, ran %v", unit.name, code, said, lab.changes())
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-540] a service of any name with nothing to end, or with an operator's own choice, is updated", func(t *testing.T) {
		for _, unit := range foreign {
			lab := newServiceLab(t, unit, 1000)
			if code, said := lab.tryUpdate(lab.runs(engine, tmuxClient), nil, nil); code != 0 {
				t.Fatalf("%s: exit %d, %s", unit.name, code, said)
			}
			lab.write(lab.unitPath(), strings.Replace(oldUnit, "Restart=always", "KillMode=mixed", 1))
			lab.reload()
			if code, said := lab.tryUpdate(lab.runs(tmuxServer), nil, nil); code != 0 {
				t.Fatalf("%s, KillMode=mixed: exit %d, %s", unit.name, code, said)
			}
		}
	})

	t.Run("[TC-PDAGENT-540] a service systemd says nothing about keeps its sessions too", func(t *testing.T) {
		lab := newServiceLab(t, foreign[0], 1000)
		lab.missing = []string{"systemctl"}
		code, said := lab.tryUpdate(lab.runs(tmuxServer), nil, nil)
		if code != exitFailed || !strings.Contains(said, "(service.not_ours). pdmux did not install this service and cannot read its settings: there is no systemctl. ") || !server.MatchString(said) {
			t.Fatalf("exit %d, %s", code, said)
		}
		if code, said := lab.tryUpdate(lab.runs(), nil, nil); code != 0 {
			t.Fatalf("without a session: exit %d, %s", code, said)
		}
	})

	t.Run("[TC-PDAGENT-540] a name that may not be in a command is in none, and the line is never too long", func(t *testing.T) {
		for _, user := range []bool{false, true} {
			for _, name := range []string{"my\\x2dpdmux.service", "$(id).service", "x;reboot.service", "\x1b[31m.service"} {
				if line := updateRefusal(serviceUnit{name, user}, serviceSettings, repairNotOurs, nil, true, true); strings.Contains(line, name) || strings.Contains(line, "systemctl") ||
					!strings.HasSuffix(line, ". That service needs KillMode=process.") || !server.MatchString(line) {
					t.Fatal(line)
				}
			}
			for length := range 248 {
				unit := serviceUnit{strings.Repeat("a", length+1) + ".service", user}
				for _, err := range []error{nil, errors.New(strings.Repeat("\U0001F600", 200))} {
					line := updateRefusal(unit, serviceSettings, repairNotOurs, err, true, true)
					if len(line) > updateLine || !utf8.ValidString(line) || !server.MatchString(line) || strings.Contains(line, "systemctl") && !strings.Contains(line, " edit "+unit.name+`". `) {
						t.Fatalf("%d bytes: %s", len(line), line)
					}
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-541] the service an agent was started in by hand says nothing about its update", func(t *testing.T) {
		both := []program{tmuxServer, engine, engineShell, jobSupervisor, jobCommand}
		for _, unit := range append(foreign, serviceUnit{name: "tmux.service", user: true}, systemAgent, userAgent) {
			for _, uid := range []int{0, 1000} {
				lab := newServiceLab(t, unit, uid)
				lab.pid = 900 // tmux, a terminal, or the agent that is the service
				if code, said := lab.tryUpdate(lab.runs(both...), nil, nil); code != 0 || len(lab.changes()) != 0 {
					t.Fatalf("%s: exit %d, %s, ran %v", unit.name, code, said, lab.changes())
				}
				lab.wantForce("stop", "control-group")
			}
		}
		// Folders of the user's systemd that are no service.
		for _, scope := range []string{"app.slice/tmux-spawn-8c6f1c5e.scope", "init.scope", "app.slice/app-gnome\\x2dterminal.slice/vte-spawn-1.scope"} {
			lab := newServiceLab(t, systemAgent, 1000)
			code, said := lab.tryUpdate(lab.runs(both...), nil, func(guard *ServiceRepair) {
				guard.cgroup = func() string { return "0::/user.slice/user-1000.slice/user@1000.service/" + scope + "\n" }
			})
			if code != 0 || len(lab.calls) != 0 {
				t.Fatalf("%s: exit %d, %s, ran %v", scope, code, said, lab.calls)
			}
		}
		// The process to compare with is the agent that runs this one, and not this one.
		if guard := NewUpdateGuard(false); guard.pid != os.Getppid() {
			t.Fatalf("compares %d, the agent is %d", guard.pid, os.Getppid())
		}
	})

	t.Run("[TC-PDAGENT-541] nothing of a service the installer does not name is changed, in an update or at a start", func(t *testing.T) {
		for _, unit := range foreign {
			for _, uid := range []int{0, 1000} {
				lab := newServiceLab(t, unit, uid)
				untouched := func(when string) {
					t.Helper()
					lab.wantForce("stop", "control-group")
					if _, err := os.Stat(unit.folder(lab.roots)); !os.IsNotExist(err) || len(lab.changes()) != 0 || len(readServiceRecords(filepath.Join(lab.home, "var"))) != 0 {
						t.Fatalf("%s as %d, %s: ran %v, its folder: %v", unit.name, uid, when, lab.changes(), err)
					}
				}
				if code, said := lab.tryUpdate(lab.runs(tmuxServer), nil, nil); code != exitFailed {
					t.Fatalf("%s: exit %d, %s", unit.name, code, said)
				}
				untouched("in an update")
				// An agent that starts there does not look at it, and the host page gets no notice.
				if repair, _ := lab.start(AgentVersion); len(lab.calls) != 0 || repair.Notices() != nil {
					t.Fatalf("%s: a start ran %v and says %v", unit.name, lab.calls, repair.Notices())
				}
				untouched("at a start")
			}
		}
	})

	t.Run("[TC-PDAGENT-486] a verify somebody runs by hand connects and touches nothing", func(t *testing.T) {
		h := newHarness(t)
		h.deps.UpdateGuard = func(bool) *ServiceRepair { t.Fatal("looked at the service"); return nil }
		if code := h.run("verify", "--server", "https://pdmux.example.com", "--token", commandToken); code != 0 {
			t.Fatalf("exit %d, %s", code, h.stderr.String())
		}
	})

	t.Run("[TC-PDAGENT-486] a service that keeps its sessions is left as it is", func(t *testing.T) {
		for _, mode := range []string{"process", "none"} {
			lab := newServiceLab(t, systemAgent, 1000)
			lab.write(lab.unitPath(), strings.Replace(oldUnit, "Restart=always", "KillMode="+mode, 1))
			lab.reload()
			if code, said := lab.tryUpdate(lab.runs(tmuxServer), nil, nil); code != 0 || len(lab.changes()) != 0 {
				t.Fatalf("exit %d, %s, ran %v", code, said, lab.changes())
			}
		}
	})

	t.Run("[TC-PDAGENT-487] a sudo that hangs is not waited for", func(t *testing.T) {
		// With the connection, and what a command that does not end is given on top.
		if all := DefaultProbeTimeout + guardTime + 2*time.Second; all > update.DefaultVerifyTimeout-5*time.Second {
			t.Fatalf("takes %s of the %s there are", all, update.DefaultVerifyTimeout)
		}
		lab := newServiceLab(t, systemAgent, 1000)
		code, said := lab.tryUpdate(lab.runs(tmuxServer), nil, func(guard *ServiceRepair) {
			run := guard.host.run
			guard.host.run = func(ctx context.Context, env, argv []string) (string, error) {
				if argv[0] != lab.tool("sudo") {
					return run(ctx, env, argv)
				}
				if until, limited := ctx.Deadline(); !limited || time.Until(until) > guardTime {
					t.Fatalf("may take until %v", until)
				}
				ctx, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
				defer cancel()
				return runServiceCommand(ctx, env, []string{"/bin/sh", "-c", "sleep 60"})
			}
		})
		if code != exitFailed || !strings.Contains(said, "(service."+repairRefused+")") {
			t.Fatalf("exit %d, %s", code, said)
		}
	})

	t.Run("[TC-PDAGENT-488] a host that keeps the agent from its service is not changed, and not updated over open sessions", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 0)
		off := map[string]any{"serviceRepair": false}
		code, said := lab.tryUpdate(lab.runs(tmuxServer), off, nil)
		if code != exitFailed || !strings.Contains(said, `(service.off). The config file's "serviceRepair" is false. `) || len(lab.changes()) != 0 {
			t.Fatalf("exit %d, %s, ran %v", code, said, lab.changes())
		}
		if code, said = lab.tryUpdate(lab.runs(), off, nil); code != 0 || len(lab.changes()) != 0 {
			t.Fatalf("without a session: exit %d, %s, ran %v", code, said, lab.changes())
		}
	})
}

func TestOpenIn(t *testing.T) {
	const own = "0::/system.slice/pdmux-agent.service\n"
	// Hybrid systemd, and a folder below the service's own.
	const hybrid = "12:pids:/system.slice/pdmux-agent.service\n1:name=systemd:/system.slice/pdmux-agent.service\n0::/\n"
	oldServer := program{pid: 31, parent: 1, name: "tmux", cgroup: own}
	oldClient := program{pid: 32, parent: 4242, name: "tmux", cgroup: own}
	for _, c := range []struct {
		name     string
		programs []program
		want     bool
	}{
		{"[TC-PDAGENT-485] a tmux server", []program{tmuxServer}, true},
		{"[TC-PDAGENT-485] one whose cgroup has more lines", []program{{pid: 5, parent: 1, name: "tmux: server", cgroup: hybrid}}, true},
		{"[TC-PDAGENT-485] one in a folder below", []program{{pid: 5, parent: 1, name: "tmux: server", cgroup: strings.TrimSpace(own) + "/x\n"}}, true},
		{"[TC-PDAGENT-485] an old tmux, which does not say what it is", []program{oldServer, oldClient}, true},
		{"[TC-PDAGENT-486] its client alone", []program{oldClient, tmuxClient}, false},
		{"[TC-PDAGENT-485] an engine with a program", []program{engine, engineShell}, true},
		{"[TC-PDAGENT-486] an engine without one", []program{engine, {pid: 9, parent: 4242, name: "bash"}}, false},
		{"[TC-PDAGENT-486] a program that calls itself one", []program{{pid: 9, parent: 4242, name: "x) (tmux: server"}}, false},
		{"[TC-PDAGENT-486] another service's, whose name starts the same", []program{{pid: 9, parent: 1, name: "tmux: server", cgroup: "0::/system.slice/pdmux-agent.service2\n"}}, false},
		{"[TC-PDAGENT-535] a job is no session", []program{jobSupervisor, jobCommand}, false},
		{"[TC-PDAGENT-486] the same service of another user", []program{{pid: 9, parent: 1, name: "tmux: server", cgroup: "0::/user.slice/pdmux-agent.service\n"}}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			lab := newServiceLab(t, systemAgent, 0)
			if got, _ := openIn(lab.runs(c.programs...), unitPath(own, systemAgent.name)); got != c.want {
				t.Fatalf("says %v", got)
			}
		})
	}

	elsewhere := jobSupervisor
	elsewhere.cgroup = "0::/user.slice/user-1000.slice/session-4.scope\n"
	argued := func(argv ...string) []program {
		return []program{{pid: 9, parent: 1, name: "x", argv: append([]string{"/usr/bin/x"}, argv...)}}
	}
	for _, c := range []struct {
		name     string
		programs []program
		want     bool
	}{
		{"its supervisor", []program{jobSupervisor}, true},
		{"one beside sessions", []program{tmuxServer, engine, engineShell, jobSupervisor}, true},
		{"sessions alone", []program{tmuxServer, engine, engineShell}, false},
		{"one outside the service", []program{elsewhere}, false},
		{"a program of another kind", argued("job", "/tmp/notes"), false},
		{"another command of the agent's", argued("jobs", jobSupervisor.argv[2]), false},
		{"a folder that is none", argued("job", "8c6f1c5e-63a5-4c1c-9f0e-2b1f0a7d9e11"), false},
	} {
		t.Run("[TC-PDAGENT-535] a job: "+c.name, func(t *testing.T) {
			lab := newServiceLab(t, systemAgent, 0)
			if _, got := openIn(lab.runs(c.programs...), unitPath(own, systemAgent.name)); got != c.want {
				t.Fatalf("says %v", got)
			}
		})
	}
}
