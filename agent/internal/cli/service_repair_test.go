//go:build unix

package cli

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/config"
	"github.com/podosoft-dev/pdmux/agent/internal/log"
)

// serviceLab is one host with one agent service. It answers as systemd 255 does (`systemctl
// show`, measured 2026-12-16): the values are those of the last daemon-reload, a property it
// does not know is left out, and a unit it does not know has no values. An account that is
// not root may not reload the system manager or write in its folder.
type serviceLab struct {
	t     *testing.T
	home  string
	unit  serviceUnit
	roots InstanceRoots
	uid   int
	// sudo is how it answers: "" lets the account in, "password" asks for one.
	sudo    string
	groups  []string
	missing []string // programs this host does not have
	unknown []string // settings this systemd does not know
	stderr  strings.Builder

	force map[string]string
	files []string
	calls [][]string
	envs  [][]string
	pid   int
	// person acts on the host while the running agent waits for one.
	person func()
	shows  int
}

// oldUnit is the service file of an installer that wrote neither setting.
const oldUnit = "[Unit]\nDescription=pdmux agent 0.1.15\n\n[Service]\nType=simple\nExecStart=/opt/pdmux/bin/pdmux-agent run\nRestart=always\nUser=dev\n\n[Install]\nWantedBy=multi-user.target\n"

func newServiceLab(t *testing.T, unit serviceUnit, uid int) *serviceLab {
	t.Helper()
	home := t.TempDir()
	l := &serviceLab{t: t, home: home, unit: unit, uid: uid, pid: 4242, groups: []string{"dev", "sudo"}}
	l.roots = InstanceRoots{
		UserConfig: filepath.Join(home, ".config/pdmux"), SystemConfig: filepath.Join(home, "etc/pdmux"),
		UserSystemd: filepath.Join(home, ".config/systemd/user"), SystemSystemd: filepath.Join(home, "etc/systemd/system"),
		UserLaunchd: filepath.Join(home, "LaunchAgents"), SystemLaunchd: filepath.Join(home, "LaunchDaemons"),
		UserState: filepath.Join(home, "state"), SystemState: filepath.Join(home, "var"),
	}
	// What the root script calls; run itself answers a direct call.
	writeFileAt(t, l.tool("systemctl"), "#!/bin/sh\n[ ! -e "+home+"/no-reload ] || exit 1\necho \"$@\" >>"+home+"/reloads\n", 0o755)
	l.write(l.unitPath(), oldUnit)
	l.reload()
	return l
}

func (l *serviceLab) unitPath() string { return strings.TrimSuffix(l.unit.folder(l.roots), ".d") }
func (l *serviceLab) dropIn(name string) string {
	return filepath.Join(l.unit.folder(l.roots), name)
}

// lock takes away what an account that is not root may not do, unlock gives it to root.
func (l *serviceLab) lock(mode os.FileMode) {
	if l.uid == 0 || l.unit.user {
		return
	}
	for _, folder := range []string{l.unit.folder(l.roots), l.roots.SystemSystemd} {
		_ = os.Chmod(folder, mode)
	}
}

func (l *serviceLab) write(path, text string) {
	l.t.Helper()
	l.lock(0o755)
	writeFileAt(l.t, path, text, 0o644)
	l.lock(0o555)
	l.t.Cleanup(func() { l.lock(0o755) })
}

// reload reads the unit and its drop-ins in the order systemd does.
func (l *serviceLab) reload() {
	l.force, l.files = map[string]string{"OOMPolicy": "stop", "KillMode": "control-group"}, nil
	found, _ := filepath.Glob(l.dropIn("*.conf"))
	for _, path := range append([]string{l.unitPath()}, found...) {
		if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
			continue
		}
		for line := range strings.Lines(readText(l.t, path)) {
			if key, value, ok := strings.Cut(strings.TrimSpace(line), "="); ok && l.force[key] != "" {
				l.force[key] = value
			}
		}
		l.files = append(l.files, path)
	}
}

func (l *serviceLab) tool(name string) string {
	if slices.Contains(l.missing, name) {
		return ""
	}
	return filepath.Join(l.home, "usr/bin", name)
}

func (l *serviceLab) run(ctx context.Context, env, argv []string) (string, error) {
	l.calls, l.envs = append(l.calls, argv), append(l.envs, env)
	switch argv[0] {
	case l.tool("systemctl"):
		args := argv[1:]
		if user := args[0] == "--user"; user != l.unit.user {
			return "", errors.New("Failed to connect to bus")
		} else if user {
			args = args[1:]
		}
		if args[0] == "daemon-reload" && len(args) == 1 {
			if !l.unit.user && l.uid != 0 {
				return "", errors.New("Interactive authentication required.")
			}
			if _, err := os.Stat(filepath.Join(l.home, "no-reload")); err == nil {
				return "", errors.New("Failed to reload daemon")
			}
			l.reload()
			return "", nil
		}
		if args[0] != "show" {
			l.t.Fatalf("systemctl %v", args)
		}
		if l.shows++; l.person != nil && l.shows > 2 {
			l.person()
			l.person = nil
		}
		out := fmt.Sprintf("MainPID=%d\nLoadState=loaded\nFragmentPath=%s\nDropInPaths=%s\n", l.pid, l.files[0], strings.Join(l.files[1:], " "))
		if args[1] != l.unit.name {
			return "MainPID=0\nOOMPolicy=\nKillMode=control-group\nLoadState=not-found\nFragmentPath=\nDropInPaths=\n", nil
		}
		for key, value := range l.force {
			if !slices.Contains(l.unknown, key) {
				out += key + "=" + value + "\n"
			}
		}
		return out, nil
	case l.tool("sudo"):
		if argv[1] != "-n" || argv[2] != "--" {
			l.t.Fatalf("sudo would ask: %v", argv)
		}
		if l.sudo == "password" {
			return "", errors.New("exit status 1: sudo: a password is required")
		}
		l.lock(0o755)
		defer l.lock(0o555)
		command := exec.CommandContext(ctx, argv[3], argv[4:]...)
		command.Env = env
		before := l.reloads()
		out, err := command.Output()
		if l.reloads() > before {
			l.reload()
		}
		return string(out), err
	}
	l.t.Fatalf("ran %v", argv)
	return "", nil
}

func (l *serviceLab) reloads() int {
	text, _ := os.ReadFile(filepath.Join(l.home, "reloads"))
	return strings.Count(string(text), "daemon-reload\n")
}

func (l *serviceLab) host() serviceHost {
	return serviceHost{goos: "linux", roots: l.roots, tool: l.tool, run: l.run}
}

// agent is the repair of an agent of version that runs as the lab's service.
func (l *serviceLab) agent(version string) *ServiceRepair {
	slice := "/system.slice/"
	if l.unit.user {
		slice = "/user.slice/user-1000.slice/user@1000.service/app.slice/"
	}
	l.calls, l.envs, l.shows = nil, nil, 0
	return &ServiceRepair{
		Logger: log.New(log.Options{Sink: func(line string) { l.stderr.WriteString(line + "\n") }}),
		host:   l.host(), version: version, stateDir: filepath.Join(l.home, "var"),
		pid: 4242, uid: l.uid, again: time.Millisecond,
		cgroup: func() string { return "0::" + slice + l.unit.name + "\n" },
		groups: func() []string { return l.groups },
	}
}

// runToEnd runs a repair that has nothing to do. Run only waits while a notice is up.
func runToEnd(t *testing.T, repair *ServiceRepair) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if repair.Run(ctx); ctx.Err() != nil {
		t.Fatalf("still waits with %v", repair.Notices())
	}
}

// start is one start of that agent, and what it ran apart from reading.
func (l *serviceLab) start(version string) (repair *ServiceRepair, changes [][]string) {
	repair = l.agent(version)
	repair.start(l.t.Context())
	return repair, l.changes()
}

func (l *serviceLab) changes() (changes [][]string) {
	for _, call := range l.calls {
		if !slices.Contains(call, "show") {
			changes = append(changes, call)
		}
	}
	return changes
}

func (l *serviceLab) wantForce(oom, kill string) {
	l.t.Helper()
	if l.force["OOMPolicy"] != oom || l.force["KillMode"] != kill {
		l.t.Fatalf("in force: %v, want %s and %s; log:\n%s", l.force, oom, kill, l.stderr.String())
	}
}

var (
	systemAgent = serviceUnit{name: "pdmux-agent.service"}
	userAgent   = serviceUnit{name: "pdmux-agent-dev.service", user: true}
)

func TestServiceUnit(t *testing.T) {
	units := map[string]string{
		"system": RenderUnit(systemInstall(), "/opt/pdmux/bin/pdmux-agent"),
		"user":   RenderUnit(userInstall(), "/opt/pdmux/bin/pdmux-agent"),
		"link":   RenderLinkUnit("/opt/pdmux/bin/pdmux-agent", "/home/dev/link.json", nil),
	}
	t.Run("[TC-PDAGENT-435] a new service outlives a program that runs out of memory, and keeps its sessions", func(t *testing.T) {
		for name, unit := range units {
			values := serviceValues(unit)
			if values["OOMPolicy"] != "continue" || values["KillMode"] != "process" {
				t.Fatalf("%s:\n%s", name, unit)
			}
		}
	})
	t.Run("[TC-PDAGENT-436] an agent that is ended itself is started again, whatever ended it", func(t *testing.T) {
		for name, unit := range units {
			if serviceValues(unit)["Restart"] != "always" || !strings.Contains(unit, "\nStartLimitIntervalSec=0\n") ||
				strings.Contains(unit, "RestartPreventExitStatus") || strings.Contains(unit, "SuccessExitStatus") {
				t.Fatalf("%s:\n%s", name, unit)
			}
		}
		// And the drop-in of an existing host takes nothing of that away.
		for key := range serviceValues(serviceText([]string{"OOMPolicy", "KillMode"})) {
			if key != "OOMPolicy" && key != "KillMode" {
				t.Fatalf("the drop-in also sets %s", key)
			}
		}
	})
}

func TestServiceRepair(t *testing.T) {
	t.Run("[TC-PDAGENT-437] root's agent and a user's service put the file in themselves, without a restart", func(t *testing.T) {
		for name, lab := range map[string]*serviceLab{"root": newServiceLab(t, systemAgent, 0), "user": newServiceLab(t, userAgent, 1000)} {
			repair, changes := lab.start("1")
			lab.wantForce("continue", "process")
			if len(changes) != 1 || changes[0][len(changes[0])-1] != "daemon-reload" || slices.Contains(changes[0], lab.tool("sudo")) {
				t.Fatalf("%s: ran %v", name, changes)
			}
			if text := readText(t, lab.dropIn(serviceDropIn)); text != serviceText([]string{"OOMPolicy", "KillMode"}) || readText(t, lab.unitPath()) != oldUnit {
				t.Fatalf("%s: the drop-in is %q", name, text)
			}
			if repair.Notices() != nil {
				t.Fatalf("%s: %v", name, repair.Notices())
			}
			if _, changes := lab.start("2"); len(changes) != 0 {
				t.Fatalf("%s: a later start ran %v", name, changes)
			}
		}
	})

	t.Run("[TC-PDAGENT-438] another account asks sudo, with nothing in the command but constants and the unit", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		t.Setenv("PDMUX_TOKEN", "secret-of-the-environment")
		repair, changes := lab.start("1")
		lab.wantForce("continue", "process")
		want := []string{lab.tool("sudo"), "-n", "--", "/bin/sh", "-c", serviceScript, "pdmux-agent",
			lab.roots.SystemSystemd + "/pdmux-agent.service.d", lab.tool("systemctl"), serviceText([]string{"OOMPolicy", "KillMode"})}
		if len(changes) != 1 || !slices.Equal(changes[0], want) || repair.Notices() != nil {
			t.Fatalf("ran %q, notices %v", changes, repair.Notices())
		}
		for i, call := range lab.calls {
			if call[0] == lab.tool("sudo") && !slices.Equal(lab.envs[i], []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL=C"}) {
				t.Fatalf("sudo got the environment %v", lab.envs[i])
			}
			if strings.Contains(strings.Join(lab.envs[i], " "), "secret-of-the-environment") {
				t.Fatalf("%v got the host's token", call)
			}
		}
		if left, _ := filepath.Glob(lab.dropIn(".*")); len(left) != 0 || readText(t, lab.dropIn(serviceDropIn)) != want[9] {
			t.Fatalf("left %v", left)
		}
		if folder := (serviceHost{}).withDefaults("/home/dev").roots.SystemSystemd; folder != "/etc/systemd/system" {
			t.Fatalf("a real host's folder is %s", folder)
		}
	})

	t.Run("[TC-PDAGENT-438] a name or a text that is not this agent's never becomes a command", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		good := serviceText([]string{"OOMPolicy"})
		for _, unit := range []serviceUnit{{name: "x.service; reboot"}, {name: "../x.service"}, {name: "$(id).service"}, {name: "x"}, {name: "x.service\n"}, userAgent} {
			if argv, err := lab.host().sudoCommand("/usr/bin/sudo", unit, good); err == nil {
				t.Fatalf("%q became %q", unit.name, argv)
			}
		}
		if argv, err := lab.host().sudoCommand("/usr/bin/sudo", systemAgent, good+"ExecStartPre=/bin/true\n"); err == nil {
			t.Fatalf("%q", argv)
		}
		for _, name := range []string{"pdmux-agent-$(id).service", "pdmux-agent-A.service", "ssh.service", "pdmux-agent.scope"} {
			if unit, ok := unitOfProcess("0::/system.slice/" + name + "\n"); ok {
				t.Fatalf("%s was taken for %v", name, unit)
			}
		}
		for text, want := range map[string]serviceUnit{
			"0::/system.slice/pdmux-agent.service\n":                                               systemAgent,
			"0::/system.slice/pdmux-agent.service/engine\n":                                        systemAgent,
			"12:pids:/x\n1:name=systemd:/system.slice/pdmux-agent.service\n0::/\n":                 systemAgent,
			"0::/user.slice/user-1000.slice/user@1000.service/app.slice/pdmux-agent-dev.service\n": userAgent,
		} {
			if unit, ok := unitOfProcess(text); !ok || unit != want {
				t.Fatalf("%q is %v %v", text, unit, ok)
			}
		}
	})

	t.Run("[TC-PDAGENT-439] where sudo may not, nothing changes, it is asked once per version, and the page and doctor say what to do", func(t *testing.T) {
		for reason, set := range map[string]func(*serviceLab){
			repairRefused:  func(l *serviceLab) { l.sudo = "password" },
			repairNotAdmin: func(l *serviceLab) { l.groups = []string{"dev", "docker"} },
			repairNoSudo:   func(l *serviceLab) { l.missing = []string{"sudo"} },
		} {
			lab := newServiceLab(t, systemAgent, 1000)
			set(lab)
			asked := 0
			if reason == repairRefused {
				asked = 1
			}
			for _, start := range []struct {
				version string
				asked   int
			}{{AgentVersion, asked}, {AgentVersion, 0}, {"later", asked}, {"later", 0}, {AgentVersion, asked}} {
				repair, changes := lab.start(start.version)
				if len(changes) != start.asked {
					t.Fatalf("%s, version %s: ran %v", reason, start.version, changes)
				}
				notices := repair.Notices()
				if len(notices) != 1 || notices[0].Code != "service."+reason || len(notices[0].Message) > 512 ||
					!strings.HasSuffix(notices[0].Message, ". pdmux-agent.service needs OOMPolicy=continue and KillMode=process.") {
					t.Fatalf("%s: %+v", reason, notices)
				}
			}
			lab.wantForce("stop", "control-group")
			if _, err := os.Stat(lab.unit.folder(lab.roots)); !os.IsNotExist(err) {
				t.Fatalf("%s: something was made: %v", reason, err)
			}

			check := lab.doctor(false)
			command := serviceCommand(systemAgent, serviceSettings)
			if reason == repairNoSudo {
				command = "as root: " + strings.TrimPrefix(command, "sudo ")
			}
			if !check.OK || !check.Warn || !strings.Contains(check.Detail, repairReasons[reason]) || !strings.HasSuffix(check.Detail, command) {
				t.Fatalf("%s: doctor says %+v", reason, check)
			}
			if text := FormatChecks([]Check{check}); !strings.HasPrefix(text, "WARN  service") || !strings.HasSuffix(text, "No check failed; 1 to look at.") {
				t.Fatalf("%s", text)
			}
		}
	})

	t.Run("[TC-PDAGENT-439] the command a person is given does it, and the notice goes", func(t *testing.T) {
		for _, unit := range []serviceUnit{systemAgent, userAgent} {
			lab := newServiceLab(t, unit, 1000)
			lab.sudo = "password"
			if unit.user {
				lab.write(filepath.Join(lab.home, "no-reload"), "")
			}
			repair := lab.agent("1")
			lab.person = func() {
				if len(repair.Notices()) != 1 {
					t.Fatal("no notice")
				}
				_ = os.Remove(filepath.Join(lab.home, "no-reload"))
				// The same command, on this host's folders.
				command := strings.NewReplacer("sudo sh", "sh", "/etc/systemd/system", lab.roots.SystemSystemd, "~/.config/systemd/user", lab.roots.UserSystemd,
					"systemctl", lab.tool("systemctl")).Replace(serviceCommand(unit, serviceSettings))
				lab.lock(0o755)
				if out, err := exec.Command("/bin/sh", "-c", command).CombinedOutput(); err != nil || lab.reloads() != 1 {
					t.Fatalf("%s: %v %s", command, err, out)
				}
				lab.reload()
				lab.lock(0o555)
			}
			ctx, stop := context.WithTimeout(t.Context(), 10*time.Second)
			defer stop()
			repair.Run(ctx)
			lab.wantForce("continue", "process")
			if ctx.Err() != nil || repair.Notices() != nil {
				t.Fatalf("still says %v", repair.Notices())
			}
			if check := lab.doctor(false); check.Warn || !strings.Contains(check.Detail, "OOMPolicy=continue, KillMode=process") {
				t.Fatalf("doctor says %+v", check)
			}
		}
	})

	t.Run("[TC-PDAGENT-440] a service that only lacks KillMode=process gets that", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		lab.write(lab.unitPath(), strings.Replace(oldUnit, "Restart=always", "Restart=always\nOOMPolicy=continue", 1))
		lab.reload()
		lab.start("1")
		lab.wantForce("continue", "process")
		if got := readText(t, lab.dropIn(serviceDropIn)); got != serviceText([]string{"KillMode"}) {
			t.Fatalf("the drop-in is %q", got)
		}
	})

	t.Run("[TC-PDAGENT-441] what an operator wrote stays, and a service that has both is left alone", func(t *testing.T) {
		for _, c := range []struct {
			name, unit, dropIn string
			oom, kill          string
		}{
			{"both in the unit", strings.Replace(oldUnit, "Restart=always", "OOMPolicy=continue\nKillMode=process", 1), "", "continue", "process"},
			{"both in a drop-in", oldUnit, "[Service]\nOOMPolicy=continue\nKillMode=process\n", "continue", "process"},
			{"others in the unit", strings.Replace(oldUnit, "Restart=always", "OOMPolicy=kill\nKillMode=mixed", 1), "", "kill", "mixed"},
			{"the defaults, written down", oldUnit, "[Service]\nOOMPolicy=stop\nKillMode=control-group\n", "stop", "control-group"},
		} {
			lab := newServiceLab(t, systemAgent, 1000)
			lab.write(lab.unitPath(), c.unit)
			if c.dropIn != "" {
				lab.write(lab.dropIn("10-own.conf"), c.dropIn)
			}
			lab.reload()
			repair, changes := lab.start("1")
			lab.wantForce(c.oom, c.kill)
			if len(changes) != 0 || repair.Notices() != nil || len(readServiceRecords(filepath.Join(lab.home, "var"))) != 0 {
				t.Fatalf("%s: ran %v, says %v", c.name, changes, repair.Notices())
			}
			if check := lab.doctor(false); check.Warn || strings.Contains(check.Detail, "set on this host") != (c.oom != "continue") {
				t.Fatalf("%s: doctor says %+v", c.name, check)
			}
		}
	})

	t.Run("[TC-PDAGENT-441] a value an operator writes later wins over this agent's file", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		lab.start("1")
		lab.write(lab.dropIn("10-own.conf"), "[Service]\nOOMPolicy=stop\n")
		lab.reload()
		lab.wantForce("continue", "process") // 50- is read after 10-
		lab.start("1")
		lab.wantForce("stop", "process")
		lab.write(lab.dropIn("10-own.conf"), "[Service]\nOOMPolicy=stop\nKillMode=mixed\n")
		lab.reload()
		lab.start("1")
		lab.wantForce("stop", "mixed")
		if _, err := os.Stat(lab.dropIn(serviceDropIn)); !os.IsNotExist(err) {
			t.Fatalf("the file that says nothing is still there: %v", err)
		}
	})

	t.Run("[TC-PDAGENT-441] a drop-in of this name that somebody changed or masked is theirs", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		lab.start("1")
		edited := strings.Replace(readText(t, lab.dropIn(serviceDropIn)), "OOMPolicy=continue", "OOMPolicy=stop", 1)
		lab.write(lab.dropIn(serviceDropIn), edited)
		lab.reload()
		if repair, changes := lab.start("2"); len(changes) != 0 || repair.Notices() != nil || readText(t, lab.dropIn(serviceDropIn)) != edited {
			t.Fatalf("ran %v, says %v", changes, repair.Notices())
		}
		lab.lock(0o755)
		if err := errors.Join(os.Remove(lab.dropIn(serviceDropIn)), os.Symlink(os.DevNull, lab.dropIn(serviceDropIn))); err != nil {
			t.Fatal(err)
		}
		lab.reload()
		if repair, changes := lab.start("3"); len(changes) != 0 || repair.Notices() != nil {
			t.Fatalf("masked: ran %v, says %v", changes, repair.Notices())
		}
	})

	t.Run("[TC-PDAGENT-441] a service file that cannot be read stops the repair", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root reads every file")
		}
		lab := newServiceLab(t, systemAgent, 1000)
		lab.write(lab.dropIn("10-own.conf"), "[Service]\nOOMPolicy=stop\n")
		lab.reload()
		if err := os.Chmod(lab.dropIn("10-own.conf"), 0); err != nil {
			t.Fatal(err)
		}
		if _, changes := lab.start("1"); len(changes) != 0 {
			t.Fatalf("ran %v", changes)
		}
	})

	t.Run("[TC-PDAGENT-441] a systemd that does not know OOMPolicy is not asked for it", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		lab.unknown = []string{"OOMPolicy"}
		repair, _ := lab.start("1")
		if got := readText(t, lab.dropIn(serviceDropIn)); got != serviceText([]string{"KillMode"}) || repair.Notices() != nil {
			t.Fatalf("the drop-in is %q, says %v", got, repair.Notices())
		}
	})

	t.Run("[TC-PDAGENT-442] the host's config file switches it off", func(t *testing.T) {
		for text, warnings := range map[string]int{`{"serviceRepair": false}`: 0, `{"serviceRepair": "no"}`: 1} {
			resolved := config.Resolve(config.Input{Env: map[string]string{}, Candidates: []string{"x"}, ReadFile: func(string) (string, bool) { return text, true }})
			if !resolved.ServiceRepairOff || len(resolved.Warnings) != warnings {
				t.Fatalf("%s: %+v", text, resolved)
			}
		}
		lab := newServiceLab(t, systemAgent, 1000)
		repair := lab.agent("0.1.50")
		repair.Off = true
		runToEnd(t, repair)
		lab.wantForce("stop", "control-group")
		if len(lab.calls) != 0 || repair.Notices() != nil {
			t.Fatalf("ran %v, says %v", lab.calls, repair.Notices())
		}
		if check := lab.doctor(true); !check.OK || check.Warn || !strings.Contains(check.Detail, `"serviceRepair" is false`) {
			t.Fatalf("doctor says %+v", check)
		}

		// `run` hands the switch on, and an install over the file keeps it.
		h := newHarness(t)
		path := installedConfig(t, h, `{"server": "https://a.example.com", "token": "a", "serviceRepair": false}`, 0o600)
		var got DaemonConfig
		h.deps.Daemon = func(_ context.Context, cfg DaemonConfig) error { got = cfg; return nil }
		for _, argv := range [][]string{{"install", "--server", "https://b.example.com", "--token", commandToken, "--user"}, {"run"}} {
			if code := h.run(argv...); code != exitOK {
				t.Fatalf("%v: %d %s", argv, code, h.stderr.String())
			}
		}
		if !got.ServiceRepairOff || settingsOf(t, path)["serviceRepair"] != false {
			t.Fatalf("%+v %s", got, readText(t, path))
		}
	})

	t.Run("[TC-PDAGENT-443] a try that fails leaves no half of a file, and says so", func(t *testing.T) {
		for name, lab := range map[string]*serviceLab{"sudo": newServiceLab(t, systemAgent, 1000), "user": newServiceLab(t, userAgent, 1000)} {
			// Something in the way of the new file, and a folder that takes none.
			lab.write(lab.dropIn("."+serviceDropIn+".new/x"), "in the way")
			if lab.unit.user {
				if os.Geteuid() == 0 {
					continue
				}
				if err := os.Chmod(lab.unit.folder(lab.roots), 0o555); err != nil {
					t.Fatal(err)
				}
			}
			repair, _ := lab.start("1")
			_ = os.Chmod(lab.unit.folder(lab.roots), 0o755)
			lab.wantForce("stop", "control-group")
			if notices := repair.Notices(); len(notices) != 1 || notices[0].Code != "service."+repairFailed {
				t.Fatalf("%s: %+v", name, notices)
			}
			if files, _ := os.ReadDir(lab.unit.folder(lab.roots)); len(files) != 1 {
				t.Fatalf("%s: left %v", name, files)
			}

			// systemd does not take it: the file is whole, and nothing is beside it.
			lab = newServiceLab(t, lab.unit, 1000)
			lab.write(filepath.Join(lab.home, "no-reload"), "")
			repair, _ = lab.start("1")
			files, _ := os.ReadDir(lab.unit.folder(lab.roots))
			if len(files) != 1 || readText(t, lab.dropIn(serviceDropIn)) != serviceText([]string{"OOMPolicy", "KillMode"}) || len(repair.Notices()) != 1 {
				t.Fatalf("%s: %v %v", name, files, repair.Notices())
			}
		}
	})

	t.Run("[TC-PDAGENT-443] a disk that fills up while root writes leaves nothing behind", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		argv, err := lab.host().sudoCommand("/usr/bin/sudo", systemAgent, serviceText([]string{"OOMPolicy"}))
		if err != nil {
			t.Fatal(err)
		}
		lab.lock(0o755)
		// `mv` fails after the new file is there.
		script := strings.Replace(argv[5], "mv -f", "false", 1)
		if out, err := exec.Command(argv[3], append([]string{argv[4], script}, argv[6:]...)...).Output(); err == nil || string(out) != "started\n" {
			t.Fatalf("%v %q", err, out)
		}
		if files, _ := os.ReadDir(lab.unit.folder(lab.roots)); len(files) != 0 || lab.reloads() != 0 {
			t.Fatalf("left %v", files)
		}
	})

	t.Run("[TC-PDAGENT-439] a try that cannot be remembered is not made", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		writeFileAt(t, filepath.Join(lab.home, "var"), "not a folder", 0o600)
		if repair, changes := lab.start("1"); len(changes) != 0 || len(repair.Notices()) != 1 {
			t.Fatalf("ran %v, says %v", changes, repair.Notices())
		}
	})

	t.Run("[TC-PDAGENT-480] a try is written down before sudo runs, so an agent that ends during it does not ask again with this version", func(t *testing.T) {
		lab := newServiceLab(t, systemAgent, 1000)
		repair := lab.agent(AgentVersion)
		run, asked := repair.host.run, 0
		repair.host.run = func(ctx context.Context, env, argv []string) (string, error) {
			if argv[0] != lab.tool("sudo") {
				return run(ctx, env, argv)
			}
			asked++
			// The agent ends here: nothing after this line runs, and nothing was changed.
			runtime.Goexit()
			return "", nil
		}
		ended := make(chan struct{})
		go func() {
			defer close(ended)
			repair.start(t.Context())
		}()
		<-ended
		if asked != 1 {
			t.Fatalf("asked sudo %d times", asked)
		}
		next, changes := lab.start(AgentVersion)
		if len(changes) != 0 || len(next.Notices()) != 1 || next.Notices()[0].Code != "service."+repairFailed {
			t.Fatalf("the next start ran %v and says %+v", changes, next.Notices())
		}
		// A new version tries once more.
		if _, changes = lab.start("later"); len(changes) != 1 {
			t.Fatalf("a new version ran %v", changes)
		}
		lab.wantForce("continue", "process")
	})

	t.Run("[TC-PDAGENT-445] without systemd, or outside its service, the agent does nothing and says nothing", func(t *testing.T) {
		for name, set := range map[string]func(*serviceLab, *ServiceRepair){
			"macOS":       func(_ *serviceLab, r *ServiceRepair) { r.host.goos = "darwin" },
			"Windows":     func(_ *serviceLab, r *ServiceRepair) { r.host.goos = "windows" },
			"a container": func(_ *serviceLab, r *ServiceRepair) { r.cgroup = func() string { return "0::/\n" } },
			"no cgroups":  func(_ *serviceLab, r *ServiceRepair) { r.cgroup = func() string { return "" } },
			"a login": func(_ *serviceLab, r *ServiceRepair) {
				r.cgroup = func() string { return "0::/user.slice/user-1000.slice/session-3.scope\n" }
			},
			"started in one's terminals": func(l *serviceLab, _ *ServiceRepair) { l.pid = 77 },
			"no systemctl":               func(l *serviceLab, _ *ServiceRepair) { l.missing = []string{"systemctl"} },
		} {
			lab := newServiceLab(t, systemAgent, 1000)
			repair := &ServiceRepair{
				Logger: log.Silent(),
				host:   lab.host(), stateDir: filepath.Join(lab.home, "var"), pid: 4242, uid: 0, again: time.Millisecond,
				cgroup: func() string { return "0::/system.slice/pdmux-agent.service\n" }, groups: func() []string { return lab.groups },
			}
			set(lab, repair)
			runToEnd(t, repair)
			if repair.Notices() != nil || len(lab.changes()) != 0 {
				t.Fatalf("%s: ran %v, says %v", name, lab.calls, repair.Notices())
			}
			lab.wantForce("stop", "control-group")
		}
		lab := newServiceLab(t, systemAgent, 1000)
		host := lab.host()
		host.goos = "darwin"
		if check, ok := host.doctorService(t.Context(), ScanInstances(InstancesInput{Roots: lab.roots}), lab.config(), false); ok {
			t.Fatalf("doctor says %+v", check)
		}
	})
}

// config is the agent.json of the lab's service.
func (l *serviceLab) config() string {
	instance, _ := InstanceFromUnitName(l.unit.name)
	folder := l.roots.SystemConfig
	if l.unit.user {
		folder = l.roots.UserConfig
	}
	path := filepath.Join(folder, strings.TrimSuffix("agent-"+instance, "-")+".json")
	writeFileAt(l.t, path, "{}", 0o600)
	return path
}

func (l *serviceLab) doctor(off bool) Check {
	l.t.Helper()
	path := l.config()
	rows := ScanInstances(InstancesInput{Roots: l.roots})
	for i := range rows {
		rows[i].StateDir = filepath.Join(l.home, "var")
	}
	check, ok := l.host().doctorService(l.t.Context(), rows, path, off)
	if !ok {
		l.t.Fatalf("doctor has no line: %+v", rows)
	}
	return check
}

func TestServiceValues(t *testing.T) {
	t.Run("[TC-PDAGENT-441] a setting counts in [Service] only, not in a comment or a continued line", func(t *testing.T) {
		values := serviceValues("[Unit]\nKillMode=a\n[Service]\n#KillMode=b\n; KillMode=c\nExecStart=/bin/x \\\n  KillMode=d \\\n  e\n  OOMPolicy = stop\nOOMPolicy=kill\n[Install]\nKillMode=f\n")
		if _, found := values["KillMode"]; found || values["OOMPolicy"] != "kill" {
			t.Fatalf("%v", values)
		}
	})
}
