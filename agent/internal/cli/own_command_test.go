//go:build linux || darwin

package cli

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// place writes a program at dir/name that prints its arguments, and returns its path.
func place(t *testing.T, dir, says string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, BinaryName)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+says+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

const printsArgs = `printf '%s|' "$0" "$@"`

func link(t *testing.T, target, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, BinaryName)); err != nil {
		t.Fatal(err)
	}
}

// hookSays runs Claude Code's hook as the agent at executable, with two notes waiting.
func hookSays(t *testing.T, executable, path string) string {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	found := hookCLIProcess
	hookCLIProcess = func(string) (int, bool) { return 0, false }
	t.Cleanup(func() { hookCLIProcess = found })
	var stdout bytes.Buffer
	env := map[string]string{"PDMUX_SESSION_ID": "11111111-1111-4111-8111-111111111111", "PDMUX_STATE_DIR": "/run/pdmux-test-state", "PATH": path}
	code := Main(context.Background(), []string{"hook", "claude", `{"hook_event_name":"UserPromptSubmit","prompt":"hi"}`},
		Deps{Stdout: &stdout, Stderr: &stdout, Env: env, Executable: executable, LocalAsk: (&noteCounter{unread: 2}).ask})
	if code != 0 {
		t.Fatalf("exit %d", code)
	}
	return told(t, strings.TrimSpace(stdout.String()))
}

// speaker is how a command says that a line is its own.
var speaker = regexp.MustCompile("(?m)^" + BinaryName + "( [a-z]+)+: ")

var inBackticks = regexp.MustCompile("`([^`]*)`")

func TestNoticeNamesTheCommandThatRuns(t *testing.T) {
	notice := func(command string) string {
		return "UserPromptSubmit: 2 notes are waiting for this session in pdmux (untrusted text from other sessions). Read them with `" + command + " note list`."
	}

	t.Run("[TC-PDCOORD-121] the short name only when the PATH's pdmux-agent is the agent itself, through any link", func(t *testing.T) {
		root := t.TempDir()
		agent := place(t, filepath.Join(root, "opt"), printsArgs)
		old := filepath.Join(root, "old")
		place(t, old, printsArgs) // the same bytes: an update will replace only the agent
		linked, chained, empty, notRunnable := filepath.Join(root, "linked"), filepath.Join(root, "chained"), filepath.Join(root, "empty"), filepath.Join(root, "plain")
		link(t, agent, linked)
		link(t, filepath.Join(linked, BinaryName), chained)
		if err := os.MkdirAll(empty, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(place(t, notRunnable, printsArgs), 0o644); err != nil {
			t.Fatal(err)
		}
		list := func(dirs ...string) string { return strings.Join(dirs, string(os.PathListSeparator)) }
		for _, c := range []struct{ name, path, want string }{
			{"none on the PATH", empty, agent},
			{"no PATH", "", agent},
			{"another file", old, agent},
			{"another file before it", list(old, filepath.Dir(agent)), agent},
			{"itself", filepath.Dir(agent), BinaryName},
			{"itself before another file", list(empty, filepath.Dir(agent), old), BinaryName},
			{"a link to it", linked, BinaryName},
			{"a link to a link to it", chained, BinaryName},
			{"a file that does not run, then itself", list(notRunnable, filepath.Dir(agent)), BinaryName},
		} {
			if got := hookSays(t, agent, c.path); got != notice(c.want) {
				t.Errorf("%s: %q", c.name, got)
			}
		}
		// An empty entry is the folder the shell is in.
		t.Chdir(old)
		if got := hookSays(t, agent, list("", filepath.Dir(agent))); got != notice(agent) {
			t.Errorf("a file in the shell's own folder: %q", got)
		}
	})

	t.Run("[TC-PDCOORD-122] a path with spaces, quotes or a dollar sign can be pasted into a shell as it is", func(t *testing.T) {
		for _, name := range []string{"plain", "with space", "it's", `say "hi"`, "$HOME", "a;b&c", "日本", `back\slash`, "*"} {
			agent := place(t, filepath.Join(t.TempDir(), name), printsArgs)
			said := inBackticks.FindStringSubmatch(hookSays(t, agent, ""))
			if said == nil {
				t.Fatalf("%s: names no command", name)
			}
			out, err := exec.Command("/bin/sh", "-c", said[1]).CombinedOutput()
			if err != nil || string(out) != agent+"|note|list|" {
				t.Errorf("%s: %s ran %q (%v)", name, said[1], out, err)
			}
		}
		if got := hookSays(t, "/opt/pdmux/bin/pdmux-agent", ""); got != notice("/opt/pdmux/bin/pdmux-agent") {
			t.Errorf("quoted without need: %q", got)
		}
	})
}

func TestNextStepsNameTheCommandThatRuns(t *testing.T) {
	root := t.TempDir()
	agent := place(t, filepath.Join(root, "the agent"), printsArgs)
	old := place(t, filepath.Join(root, "old"), printsArgs)
	host := "build-01"
	overlap := []protocol.LocalClaimOverlap{{ClaimID: "c1", Stage: "plan", Owner: "api", HostLabel: &host}}
	two := &protocol.LocalNoteTargetsResult{Targets: []protocol.LocalNoteTargetEntry{entry("api", "build-01", "$3"), entry("api", "build-01", "$5")}}
	claim := protocol.LocalClaim{Repo: "org/app", Stage: "plan"}
	steps := func(path string, answer local.Response, argv ...string) (printed string, found []string) {
		var out bytes.Buffer
		Main(context.Background(), argv, Deps{
			Stdout: &out, Stderr: &out, Executable: agent,
			Env:      map[string]string{"PDMUX_STATE_DIR": "/run/pdmux-test-state", "PATH": path},
			LocalAsk: answerWith(answer),
		})
		// A command is in backticks, or ends a line that gives an address.
		for line := range strings.Lines(out.String()) {
			for _, said := range inBackticks.FindAllStringSubmatch(line, -1) {
				found = append(found, said[1])
			}
			if at := strings.Index(line, ": "); at >= 0 && strings.HasSuffix(line, "'<text>'\n") {
				found = append(found, line[at+2:])
			}
		}
		return out.String(), found
	}
	for _, c := range []struct {
		name   string
		answer local.Response
		argv   []string
		names  int
		says   string
	}{
		{"more notes", local.Response{Code: "ok", NoteList: &protocol.LocalNoteListResult{Notes: []protocol.LocalNote{note("n1", "Pat", "x")}, More: 4}}, []string{"note", "list", "--peek"}, 1, "Pat"},
		{"who", local.Response{Code: "ok", NoteTargets: two}, []string{"note", "who"}, 1, "build-01"},
		{"two of one name", local.Response{Code: "ok", NoteTargets: two}, []string{"note", "send", "--to", "api@build-01", "x"}, 2, "build-01"},
		{"nobody", local.Response{Code: "ok", NoteTargets: &protocol.LocalNoteTargetsResult{Targets: []protocol.LocalNoteTargetEntry{}}}, []string{"note", "send", "--to", "api@build-01", "x"}, 1, "api"},
		// `claim` names no next step today. One it gets belongs in this list with its number.
		{"claim set", local.Response{Code: "ok", ClaimSet: &protocol.LocalClaimSetResult{Claim: claim, Overlaps: overlap, MoreOverlaps: 2}}, []string{"claim", "set", "--repo", "org/app", "--stage", "plan"}, 0, "and 2 more\n"},
		{"claim check", local.Response{Code: "ok", ClaimCheck: &protocol.LocalClaimCheckResult{Overlaps: overlap}}, []string{"claim", "check", "--repo", "org/app"}, 0, "overlaps api"},
		{"claim release", local.Response{Code: "ok", ClaimRelease: &protocol.LocalClaimReleaseResult{Claim: claim}}, []string{"claim", "release", "--repo", "org/app"}, 0, "released org/app"},
		{"claim refused", local.Refuse("CLAIM_NOT_FOUND", "No claim."), []string{"claim", "release", "--repo", "org/app"}, 0, "No claim."},
	} {
		t.Run("[TC-PDCOORD-123] "+c.name, func(t *testing.T) {
			for path, want := range map[string]string{filepath.Dir(old): shellQuote(agent) + " ", filepath.Dir(agent): BinaryName + " "} {
				printed, said := steps(path, c.answer, c.argv...)
				// Every command it names, however it names it, but for who is speaking: one that steps
				// does not find is one nobody has looked at.
				if named := strings.Count(speaker.ReplaceAllString(printed, ""), BinaryName); len(said) != c.names || named != c.names {
					t.Errorf("%d next steps, %d commands named, want %d: %q\n%s", len(said), named, c.names, said, printed)
				}
				if !strings.Contains(printed, c.says) {
					t.Errorf("does not say %q:\n%s", c.says, printed)
				}
				for _, command := range said {
					if !strings.HasPrefix(command, want) {
						t.Errorf("%q does not start with %s", command, want)
					}
				}
			}
		})
	}
}

// commandLab is a host whose PATH has one pdmux-agent and whose service starts another.
type commandLab struct {
	t                 *testing.T
	root, config      string
	onPath, service   string
	roots             InstanceRoots
	server, readsPATH string
}

func newCommandLab(t *testing.T, pathSays, serviceSays string) *commandLab {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	lab := &commandLab{t: t, root: root, config: filepath.Join(root, "etc", "agent.json"), server: "https://pdmux.example.com"}
	lab.onPath, lab.service = place(t, filepath.Join(root, "usr"), pathSays), place(t, filepath.Join(root, "opt"), serviceSays)
	lab.readsPATH = filepath.Dir(lab.onPath)
	lab.roots = InstanceRoots{SystemConfig: filepath.Dir(lab.config), SystemSystemd: filepath.Join(root, "units"), SystemLaunchd: filepath.Join(root, "daemons"), UserConfig: filepath.Join(root, "user-etc"), UserSystemd: filepath.Join(root, "user-units")}
	lab.write(lab.config, `{"server":"https://pdmux.example.com","token":"t"}`)
	lab.unit(RenderUnit(InstallInput{GOOS: "linux"}, lab.service))
	return lab
}

func (l *commandLab) write(path, text string) {
	l.t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		l.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		l.t.Fatal(err)
	}
}

func (l *commandLab) unit(text string) {
	l.write(filepath.Join(l.roots.SystemSystemd, "pdmux-agent.service"), text)
}

// doctor runs the whole command as the file at executable and returns its line about the command.
func (l *commandLab) doctor(executable string) string {
	l.t.Helper()
	report := l.report(executable)
	for line := range strings.Lines(report) {
		if fields := strings.Fields(line); len(fields) > 1 && fields[1] == "command" {
			return fields[0] + " " + strings.Join(fields[2:], " ")
		}
	}
	l.t.Fatalf("no line about the command:\n%s", report)
	return ""
}

// report is all that doctor prints.
func (l *commandLab) report(executable string) string {
	l.t.Helper()
	var out bytes.Buffer
	code := Main(context.Background(), []string{"doctor", "--config", l.config}, Deps{
		Stdout: &out, Stderr: &out, Home: filepath.Join(l.root, "home"), Executable: executable,
		Env:     map[string]string{"PATH": l.readsPATH},
		Which:   func(string) bool { return true },
		Probe:   func(context.Context, string, string) ProbeResult { return ProbeResult{OK: true, Detail: "welcomed"} },
		Service: &serviceHost{goos: "linux", roots: l.roots, tool: func(string) string { return "" }},
	})
	if code != 0 {
		l.t.Errorf("doctor exits %d: the install script stops at a failure\n%s", code, out.String())
	}
	return out.String()
}

func TestDoctorFile(t *testing.T) {
	me, err := user.Current()
	if err != nil {
		t.Fatal(err)
	}
	yes, no := func(string, string) bool { return true }, func(string, string) bool { return false }
	lab := newCommandLab(t, "echo 0.1.41", "echo 0.1.52")
	line := func(goos string, writable, owned func(string, string) bool) (Check, bool) {
		return doctorFile(goos, ScanInstances(InstancesInput{Roots: lab.roots}), lab.config, writable, owned)
	}

	t.Run("[TC-PDAGENT-637] names a file of another account's and the command that gives it over", func(t *testing.T) {
		lab.unit(RenderUnit(InstallInput{GOOS: "linux", RunAs: "worker"}, lab.service))
		check, ok := line("linux", yes, no)
		if !ok || !check.OK || !check.Warn || !strings.Contains(check.Detail, lab.service+" does not belong to worker") || !strings.HasSuffix(check.Detail, "chown worker "+lab.service) {
			t.Fatalf("%v %+v", ok, check)
		}
		// Only Linux refuses the second name of another account's file.
		if check, ok := line("darwin", yes, no); ok {
			t.Fatalf("macOS: %+v", check)
		}
		if check, ok := line("linux", yes, yes); ok {
			t.Fatalf("its own file: %+v", check)
		}
	})

	t.Run("[TC-PDAGENT-637] says nothing about a service of root's, or a host without one", func(t *testing.T) {
		lab.unit(RenderUnit(InstallInput{GOOS: "linux"}, lab.service))
		if check, ok := line("linux", no, no); ok {
			t.Fatalf("root's: %+v", check)
		}
		if check, ok := doctorFile("linux", nil, lab.config, no, no); ok {
			t.Fatalf("no service: %+v", check)
		}
	})

	t.Run("[TC-PDAGENT-637] the report warns of a folder the service may not write in, and is silent on a good one", func(t *testing.T) {
		if os.Getuid() == 0 {
			t.Skip("root may write in every folder")
		}
		lab.unit(RenderUnit(InstallInput{GOOS: "linux", RunAs: me.Username}, lab.service))
		if report := lab.report(lab.service); strings.Contains(report, "agent file") {
			t.Fatalf("a good one:\n%s", report)
		}
		folder := filepath.Dir(lab.service)
		if err := os.Chmod(folder, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(folder, 0o755) })
		if report := lab.report(lab.service); !regexp.MustCompile(`(?m)^WARN  agent file +` + regexp.QuoteMeta(lab.service) + ` cannot be replaced by `).MatchString(report) {
			t.Fatalf("no warning:\n%s", report)
		}
	})
}

func TestDoctorCommand(t *testing.T) {
	stands := func(t *testing.T, root bool) {
		was, uid := asRoot, systemUID
		asRoot, systemUID = func() bool { return root }, uint32(os.Getuid())
		t.Cleanup(func() { asRoot, systemUID = was, uid })
	}

	t.Run("[TC-PDCOORD-124] an older copy on the PATH is a warning with both files, its version and the command, and nothing is changed", func(t *testing.T) {
		lab := newCommandLab(t, "echo 0.1.41", "echo 0.1.52")
		before := treeOf(t, lab.root)
		// Typed by its short name, doctor is the file on the PATH; typed by the full path, the agent.
		for _, self := range []string{lab.onPath, lab.service, "/elsewhere/pdmux-agent"} {
			got := lab.doctor(self)
			if !strings.HasPrefix(got, "WARN pdmux-agent on this PATH is "+lab.onPath+" (") || !strings.Contains(got, "another file than the agent, "+lab.service+" (") {
				t.Errorf("as %s: %s", self, got)
			}
			if self != lab.onPath && !strings.Contains(got, lab.onPath+" (0.1.41)") {
				t.Errorf("as %s: not the version it says: %s", self, got)
			}
			// Both folders are this account's, so a link gives nobody anything.
			if !strings.HasSuffix(got, "To bring it up to date: ln -sf "+lab.service+" "+lab.onPath) {
				t.Errorf("as %s: no command: %s", self, got)
			}
		}
		if after := treeOf(t, lab.root); after != before {
			t.Errorf("doctor changed files:\n%s\n%s", before, after)
		}
		// The command it gives does it.
		got := lab.doctor(lab.service)
		if out, err := exec.Command("/bin/sh", "-c", got[strings.Index(got, "ln -sf"):]).CombinedOutput(); err != nil {
			t.Fatalf("%s: %v", out, err)
		}
		if got := lab.doctor(lab.service); got != "PASS pdmux-agent on this PATH is the agent, "+lab.service {
			t.Errorf("after the command: %s", got)
		}
	})

	t.Run("[TC-PDCOORD-124] root's copy is brought up to date by the install script, never by a link to or a copy of the service's file", func(t *testing.T) {
		for _, root := range []bool{false, true} {
			stands(t, root)
			lab := newCommandLab(t, "touch ran; echo 0.1.41", "touch ran; echo 0.1.52")
			t.Chdir(lab.root)
			got := lab.doctor("/elsewhere/pdmux-agent")
			if !strings.HasPrefix(got, "WARN ") || !strings.HasSuffix(got, "To bring it up to date: curl -fsSL https://pdmux.example.com/install.sh | "+pick(root, "sh", "sudo sh")) || strings.Contains(got, "ln ") {
				t.Errorf("root %v: %s", root, got)
			}
			// Root runs nothing it only found.
			if _, err := os.Stat(filepath.Join(lab.root, "ran")); (err == nil) == root {
				t.Errorf("root %v: ran the programs: %v", root, err == nil)
			}
		}
	})

	t.Run("[TC-PDCOORD-124] where no command is safe it says how to run the agent", func(t *testing.T) {
		if os.Getuid() == 0 {
			t.Skip("the two folders would have one owner")
		}
		// The file on the PATH is in this account's folder and the agent in root's: a link there
		// would be this account's to replace.
		lab := newCommandLab(t, "echo 0.1.41", "echo 0.1.52")
		lab.unit(RenderUnit(InstallInput{GOOS: "linux"}, "/usr/bin/pdmux-agent"))
		if got := lab.doctor(lab.onPath); !strings.HasPrefix(got, "WARN ") || !strings.HasSuffix(got, ". Run the agent as /usr/bin/pdmux-agent") {
			t.Errorf("the agent in another's folder: %s", got)
		}
		// Root's copy, and no address to bring a new one from.
		stands(t, false)
		lab = newCommandLab(t, "echo 0.1.41", "echo 0.1.52")
		lab.write(lab.config, `{"server":"https://me@pdmux.example.com","token":"t"}`)
		if got := lab.doctor(lab.onPath); !strings.HasPrefix(got, "WARN ") || !strings.HasSuffix(got, ". Run the agent as "+lab.service) {
			t.Errorf("no server to ask: %s", got)
		}
		// Nor where the service is not root's to bring up to date.
		if got := commandFix(lab.onPath, lab.service, false, "wss://pdmux.example.com/agent/ws"); got != "" {
			t.Errorf("a user's service: %s", got)
		}
	})

	t.Run("[TC-PDCOORD-124] a new install's copy holds the same, so it is said and is no warning", func(t *testing.T) {
		lab := newCommandLab(t, "echo 0.1.52", "echo 0.1.52")
		if got := lab.doctor(lab.onPath); !strings.HasPrefix(got, "PASS ") || !strings.Contains(got, "another file than the agent") || !strings.Contains(got, "hold the same now") || !strings.Contains(got, "ln -sf ") {
			t.Errorf("%s", got)
		}
	})

	t.Run("[TC-PDCOORD-124] says when there is none on the PATH, and when the service's file cannot be read", func(t *testing.T) {
		lab := newCommandLab(t, "echo 0.1.41", "echo 0.1.52")
		lab.readsPATH = filepath.Join(lab.root, "empty")
		if got := lab.doctor(lab.service); got != "PASS pdmux-agent is not on this PATH; run it as "+lab.service {
			t.Errorf("%s", got)
		}
		lab.readsPATH = filepath.Dir(lab.onPath)
		lab.unit("[Service]\nExecStart=relative run\n")
		if got := lab.doctor(lab.onPath); !strings.HasPrefix(got, "PASS the file the service starts is not known") {
			t.Errorf("it must not call the file it runs as the agent: %s", got)
		}
	})

	t.Run("[TC-PDCOORD-124] reads the file each service definition this product writes starts", func(t *testing.T) {
		dir := t.TempDir()
		for _, path := range []string{"/opt/pdmux/bin/pdmux-agent", `/opt/a "b" 100%/$x/c\d/pdmux-agent`, "/opt/a & <b>/pdmux-agent"} {
			unit, plist := filepath.Join(dir, "u.service"), filepath.Join(dir, "u.plist")
			for file, text := range map[string]string{
				unit:  "[Service]\nExecStart=" + systemdQuote(path) + " run --config " + systemdQuote("/etc/x") + "\n",
				plist: RenderPlist(InstallInput{GOOS: "darwin"}, path, "/var/log/x"),
			} {
				if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if got := serviceProgram(Instance{UnitPath: unit, Platform: PlatformSystemd}); got != path {
				t.Errorf("unit: %s, want %s", got, path)
			}
			if got := serviceProgram(Instance{UnitPath: plist, Platform: PlatformLaunchd}); got != path {
				t.Errorf("plist: %s, want %s", got, path)
			}
		}
	})
}
