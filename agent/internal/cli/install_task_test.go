package cli

import (
	"encoding/binary"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
)

// fakeWindows is a machine's scheduled tasks and its one supervisor.
type fakeWindows struct {
	elevated bool
	tasks    map[string]string
	calls    []string
	plan     WindowsPlan
	alive    bool
	open     bool // a terminal is still open
	stopped  int
	later    []string
	refuse   string // the schtasks verb that fails
	above    bool   // the running agent has rights that this process does not
	fixed    bool   // the task was registered with rights that this process does not have
}

const windowsSID = "S-1-5-21-1-2-3-1001"

// noAgentTask is a task of the same name that this account's installer did not make.
var noAgentTask = map[string]string{
	"a task made by hand":     "<Task><UserId>" + windowsSID + "</UserId>run-agent.ps1</Task>",
	"another account's agent": "<Task><UserId>S-1-5-21-1-2-3-1002</UserId>supervise --config</Task>",
}

func (f *fakeWindows) system() WindowsSystem {
	return WindowsSystem{
		Elevated:   func() bool { return f.elevated },
		AccountSID: func() (string, error) { return windowsSID, nil },
		Tasks: func(argv ...string) (string, error) {
			f.calls = append(f.calls, strings.Join(argv, " "))
			if argv[0] == f.refuse {
				return "Access is denied.", errors.New("exit status 1")
			}
			name := argv[2]
			switch argv[0] {
			case "/Query":
				if _, ok := f.tasks[name]; !ok {
					return "", errors.New("exit status 1")
				}
				return f.tasks[name], nil
			case "/Create":
				data, err := os.ReadFile(argv[4])
				if err != nil {
					return "", err
				}
				units := make([]uint16, 0, len(data)/2)
				for i := 2; i+1 < len(data); i += 2 {
					units = append(units, binary.LittleEndian.Uint16(data[i:]))
				}
				f.tasks[name] = string(utf16.Decode(units))
			case "/Run":
				f.alive = true
				return "", os.WriteFile(filepath.Join(f.plan.StateDir, supervisorPIDFile), []byte("4242\n"), 0o600)
			case "/Delete":
				delete(f.tasks, name)
			}
			return "", nil
		},
		TaskExists:    func(name string) bool { return f.tasks[name] != "" },
		CanStop:       func(int) bool { return !f.above },
		CanChangeTask: func(string) bool { return !f.fixed },
		Alive:         func(pid int, binary string) bool { return f.alive && pid == 4242 && binary == f.plan.Supervisor },
		Stop:          func(int) error { f.alive = false; f.stopped++; return nil },
		RunsFrom:      func(string) bool { return f.open },
		RemoveLater:   func(path string) error { f.later = append(f.later, path); return os.Remove(path) },
		Sleep:         func(time.Duration) {},
	}
}

func windowsHarness(t *testing.T, instance string) (*harness, *fakeWindows) {
	t.Helper()
	h := newHarness(t)
	fake := &fakeWindows{elevated: true, tasks: map[string]string{}, plan: planWindows(h.home, instance)}
	system := fake.system()
	h.deps.GOOS = "windows"
	h.deps.WindowsSystem = &system
	h.deps.Service = &serviceHost{goos: "windows", roots: DefaultInstanceRoots(h.home)}
	return h, fake
}

func filesUnder(t *testing.T, dir string) []string {
	t.Helper()
	var files []string
	err := filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
		if err == nil && !entry.IsDir() {
			name, _ := filepath.Rel(dir, path)
			files = append(files, filepath.ToSlash(name))
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(files)
	return files
}

func TestNativeWindowsInstall(t *testing.T) {
	install := []string{"install", "--server", "https://pdmux.example.com", "--token", commandToken}

	t.Run("[TC-PDAGENT-581] starts with Windows by default, without a stored password", func(t *testing.T) {
		h, fake := windowsHarness(t, "")
		if code := h.run(install...); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		task := fake.tasks["pdmux-agent"]
		for _, part := range []string{"<BootTrigger>", "<LogonType>S4U</LogonType>", "<RunLevel>LeastPrivilege</RunLevel>", "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", "<Command>" + fake.plan.Supervisor + "</Command>", "S-1-5-21-1-2-3-1001"} {
			if !strings.Contains(task, part) {
				t.Errorf("the task has no %s:\n%s", part, task)
			}
		}
		if !strings.Contains(task, "<Interval>PT5M</Interval>") || !strings.Contains(task, "<Priority>5</Priority>") {
			t.Fatalf("nothing brings a killed supervisor back, or the terminals run below the normal priority:\n%s", task)
		}
		if strings.Contains(task, "LogonTrigger") || !fake.alive {
			t.Fatalf("running = %v, task:\n%s", fake.alive, task)
		}
		if _, err := os.Stat(filepath.Join(fake.plan.StateDir, "task.xml")); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("the task definition was left behind")
		}
	})

	t.Run("[TC-PDAGENT-581] --at logon needs no administrator, and shows no console window", func(t *testing.T) {
		h, fake := windowsHarness(t, "")
		fake.elevated = false
		if code := h.run(append(install, "--at", "logon")...); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		task := fake.tasks["pdmux-agent"]
		for _, part := range []string{"<LogonTrigger>", "<LogonType>InteractiveToken</LogonType>", "conhost.exe</Command>", "<Arguments>--headless "} {
			if !strings.Contains(task, part) {
				t.Errorf("the task has no %s:\n%s", part, task)
			}
		}
	})

	t.Run("[TC-PDAGENT-581] a refused install writes nothing and leaves the code unused", func(t *testing.T) {
		stub := newEnrollStub(t, func(_ int, w http.ResponseWriter) { succeed(w) })
		for name, change := range map[string]func(*fakeWindows) []string{
			"no rights":    func(f *fakeWindows) []string { f.elevated = false; return nil },
			"unknown --at": func(*fakeWindows) []string { return []string{"--at", "noon"} },
			"a task made by hand": func(f *fakeWindows) []string {
				f.tasks["pdmux-agent"] = noAgentTask["a task made by hand"]
				return nil
			},
			"another account's agent": func(f *fakeWindows) []string {
				f.tasks["pdmux-agent"] = noAgentTask["another account's agent"]
				return nil
			},
			"a task it may not read": func(f *fakeWindows) []string {
				f.tasks["pdmux-agent"], f.refuse = "x", "/Query"
				return []string{"--at", "logon"}
			},
			"a task it may read and not change": func(f *fakeWindows) []string {
				f.tasks["pdmux-agent"] = "<Task><UserId>" + windowsSID + "</UserId>supervise --config</Task>"
				f.fixed, f.elevated = true, false
				return []string{"--at", "logon"}
			},
			"an agent it may not stop": func(f *fakeWindows) []string {
				f.alive, f.above = true, true
				if err := os.MkdirAll(f.plan.StateDir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(f.plan.StateDir, supervisorPIDFile), []byte("4242"), 0o600); err != nil {
					t.Fatal(err)
				}
				return []string{"--at", "logon"}
			},
		} {
			h, fake := windowsHarness(t, "")
			extra := change(fake)
			before := filesUnder(t, h.home)
			if code := h.run(append([]string{"install", "--server", stub.url, "--code", enrollCode}, extra...)...); code != exitRefused {
				t.Fatalf("%s: exit = %d", name, code)
			}
			if after := filesUnder(t, h.home); !slices.Equal(before, after) || stub.count() != 0 {
				t.Fatalf("%s: files %v, the code was sent %d times", name, after, stub.count())
			}
			for _, call := range fake.calls {
				if !strings.HasPrefix(call, "/Query") {
					t.Fatalf("%s: ran schtasks %s", name, call)
				}
			}
		}
	})

	t.Run("[TC-PDAGENT-581] an upgrade keeps when the agent starts, and one that fails starts the agent it stopped", func(t *testing.T) {
		h, fake := windowsHarness(t, "")
		fake.elevated = false
		if code := h.run(append(install, "--at", "logon")...); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		if code := h.run(install...); code != exitOK || !strings.Contains(fake.tasks["pdmux-agent"], "<LogonTrigger>") {
			t.Fatalf("exit = %d, task:\n%s", code, fake.tasks["pdmux-agent"])
		}
		fake.refuse, fake.calls = "/Create", nil
		if code := h.run(install...); code != exitFailed || !fake.alive {
			t.Fatalf("exit = %d, running = %v", code, fake.alive)
		}
		if strings.Contains(strings.Join(fake.calls, " "), "/DISABLE") {
			t.Fatalf("an install that is cut off would leave the task off: %q", fake.calls)
		}
	})

	t.Run("[TC-PDAGENT-581] a dry run changes nothing, and --at is refused elsewhere", func(t *testing.T) {
		h, fake := windowsHarness(t, "")
		before := filesUnder(t, h.home)
		if code := h.run(append(install, "--dry-run")...); code != exitOK {
			t.Fatalf("exit = %d", code)
		}
		if after := filesUnder(t, h.home); !slices.Equal(before, after) || len(fake.tasks) != 0 {
			t.Fatalf("files = %v, tasks = %v", after, fake.tasks)
		}
		h = newHarness(t)
		if code := h.run(append(install, "--user", "--at", "boot")...); code != exitRefused {
			t.Fatalf("linux took --at: exit = %d", code)
		}
	})

	t.Run("[TC-PDAGENT-582] the token is in the config file and nowhere else", func(t *testing.T) {
		h, fake := windowsHarness(t, "")
		if code := h.run(install...); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		if text := readText(t, fake.plan.ConfigPath); !strings.Contains(text, commandToken) {
			t.Fatalf("config = %s", text)
		}
		said := h.stdout.String() + h.stderr.String() + fake.tasks["pdmux-agent"] + strings.Join(fake.calls, "\n")
		for _, name := range filesUnder(t, fake.plan.StateDir) {
			said += readText(t, filepath.Join(fake.plan.StateDir, name))
		}
		if strings.Contains(said, commandToken) {
			t.Fatal("the token is somewhere besides the config file")
		}
	})

	t.Run("[TC-PDAGENT-581] installing again stops the agent, replaces it and keeps the settings", func(t *testing.T) {
		h, fake := windowsHarness(t, "")
		if code := h.run(append(install, "--no-hooks")...); code != exitOK {
			t.Fatalf("exit = %d", code)
		}
		if err := os.WriteFile(h.deps.Executable, []byte("newer binary"), 0o755); err != nil {
			t.Fatal(err)
		}
		if code := h.run(install...); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		if fake.stopped != 1 || !fake.alive {
			t.Fatalf("stopped %d times, running = %v", fake.stopped, fake.alive)
		}
		for _, path := range []string{fake.plan.ExecPath, fake.plan.Supervisor} {
			if got := readText(t, path); got != "newer binary" {
				t.Fatalf("%s = %q", path, got)
			}
		}
		if text := readText(t, fake.plan.ConfigPath); !strings.Contains(text, `"hooks": false`) {
			t.Fatalf("the setting is gone: %s", text)
		}
	})
}

func TestNativeWindowsUninstall(t *testing.T) {
	installed := func(t *testing.T, instance string) (*harness, *fakeWindows) {
		h, fake := windowsHarness(t, instance)
		argv := []string{"install", "--server", "https://pdmux.example.com", "--token", commandToken}
		if instance != "" {
			argv = append(argv, "--instance", instance)
		}
		if code := h.run(argv...); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		for _, suffix := range []string{".bak", ".bak.1", ".failed"} {
			writeFileAt(t, fake.plan.ExecPath+suffix, "older", 0o755)
		}
		writeFileAt(t, filepath.Join(fake.plan.StateDir, "sessions", "default", "engines", "x", "pdmux-agent.exe"), "engine", 0o755)
		h.stdout.Reset()
		return h, fake
	}

	t.Run("[TC-PDAGENT-584] leaves nothing of the agent, even run from its own binary", func(t *testing.T) {
		h, fake := installed(t, "")
		h.deps.Executable = fake.plan.ExecPath
		if code := h.run("uninstall"); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		// bin/pdmux-agent is what the test installed from.
		if left := filesUnder(t, h.home); !slices.Equal(left, []string{"bin/pdmux-agent"}) {
			t.Fatalf("left = %v", left)
		}
		if len(fake.tasks) != 0 || fake.alive || len(fake.later) != 1 {
			t.Fatalf("tasks = %v, running = %v, removed later = %v", fake.tasks, fake.alive, fake.later)
		}
	})

	t.Run("[TC-PDAGENT-584] keeps the files of terminals that are still open, and says so", func(t *testing.T) {
		h, fake := installed(t, "")
		fake.open = true
		if code := h.run("uninstall"); code != exitOK {
			t.Fatalf("exit = %d", code)
		}
		if left := filesUnder(t, fake.plan.StateDir); !slices.Equal(left, []string{"sessions/default/engines/x/pdmux-agent.exe"}) {
			t.Fatalf("left = %v", left)
		}
		if !strings.Contains(h.stdout.String(), filepath.Join(fake.plan.StateDir, "sessions")) {
			t.Fatalf("not said: %s", h.stdout.String())
		}
	})

	t.Run("[TC-PDAGENT-584] touches neither the agent beside it nor a task it did not make", func(t *testing.T) {
		h, fake := installed(t, "")
		beside := planWindows(h.home, "spare")
		writeFileAt(t, beside.ConfigPath, "{}", 0o600)
		writeFileAt(t, hookLedgerPath(h.home), "{}", 0o600)
		writeFileAt(t, filepath.Join(beside.StateDir, "link.json"), "{}", 0o600)
		if code := h.run("uninstall"); code != exitOK {
			t.Fatalf("exit = %d, stderr = %s", code, h.stderr.String())
		}
		readText(t, beside.ConfigPath)
		readText(t, filepath.Join(beside.StateDir, "link.json"))
		if !strings.Contains(h.stdout.String(), "left the AI CLI hooks") {
			t.Fatalf("the hooks another agent uses: %s", h.stdout.String())
		}
		// What a person chose about the hooks stays, and the command says where it is.
		if !strings.Contains(h.stdout.String(), hookLedgerPath(h.home)) || !exists(hookLedgerPath(h.home)) {
			t.Fatalf("the hook choices: %s", h.stdout.String())
		}

		for name, definition := range noAgentTask {
			h, fake = windowsHarness(t, "")
			fake.tasks["pdmux-agent"] = definition
			writeFileAt(t, fake.plan.ConfigPath, "{}", 0o600)
			if code := h.run("uninstall"); code != exitRefused || len(fake.tasks) != 1 {
				t.Fatalf("%s: exit = %d, tasks = %v", name, code, fake.tasks)
			}
			readText(t, fake.plan.ConfigPath)
		}
	})

	t.Run("[TC-PDAGENT-584] an uninstall without the rights to finish deletes nothing", func(t *testing.T) {
		h, fake := installed(t, "")
		before := filesUnder(t, h.home)
		fake.fixed = true
		if code := h.run("uninstall"); code != exitRefused || len(fake.tasks) != 1 {
			t.Fatalf("exit = %d, tasks = %v", code, fake.tasks)
		}
		if left := filesUnder(t, h.home); !slices.Equal(left, before) {
			t.Fatalf("left = %v, want %v", left, before)
		}
	})

	t.Run("[TC-PDAGENT-584] an uninstall that could not delete a program is finished by a second one", func(t *testing.T) {
		h, fake := installed(t, "")
		// A folder with something in it cannot be deleted as a file.
		blocked := fake.plan.ExecPath + ".new"
		writeFileAt(t, filepath.Join(blocked, "x"), "x", 0o600)
		if code := h.run("uninstall"); code != exitFailed {
			t.Fatalf("exit = %d", code)
		}
		if err := os.RemoveAll(blocked); err != nil {
			t.Fatal(err)
		}
		if code := h.run("uninstall"); code != exitOK {
			t.Fatalf("the second: exit = %d, stderr = %s", code, h.stderr.String())
		}
		if left := filesUnder(t, h.home); !slices.Equal(left, []string{"bin/pdmux-agent"}) {
			t.Fatalf("left = %v", left)
		}
	})

	t.Run("[TC-PDAGENT-584] a dry run and a task that cannot be deleted leave the files", func(t *testing.T) {
		h, fake := installed(t, "spare")
		before := filesUnder(t, h.home)
		if code := h.run("uninstall", "--instance", "spare", "--dry-run"); code != exitOK || !fake.alive {
			t.Fatalf("exit = %d, running = %v", code, fake.alive)
		}
		if after := filesUnder(t, h.home); !slices.Equal(before, after) {
			t.Fatalf("a dry run changed %v to %v", before, after)
		}
		fake.refuse = "/Delete"
		if code := h.run("uninstall", "--instance", "spare"); code != exitFailed {
			t.Fatalf("exit = %d", code)
		}
		readText(t, fake.plan.ConfigPath)
	})

	t.Run("[TC-PDAGENT-581] doctor and instances name the task that starts the agent", func(t *testing.T) {
		h, fake := installed(t, "")
		h.run("doctor")
		if !strings.Contains(h.stdout.String(), "the scheduled task pdmux-agent runs it (supervisor 4242)") {
			t.Fatalf("doctor said: %s", h.stdout.String())
		}
		h.stdout.Reset()
		fake.alive = false
		if code := h.run("doctor"); code != exitFailed || !strings.Contains(h.stdout.String(), "the agent is not running") {
			t.Fatalf("exit = %d, doctor said: %s", code, h.stdout.String())
		}
		h.stdout.Reset()
		h.run("instances")
		if strings.Contains(h.stdout.String(), "no service unit") {
			t.Fatalf("instances said: %s", h.stdout.String())
		}
	})
}
