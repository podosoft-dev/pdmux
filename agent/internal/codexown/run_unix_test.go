//go:build !windows

package codexown

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/codexown/codexfake"
)

// rootEnv is Root for the programs a test starts.
const rootEnv = "PDMUX_TEST_CODEX_ROOT"

// TestMain makes this binary the two programs of a chat's terminal: Codex, under that name, and
// the agent with one of this package's commands.
func TestMain(m *testing.M) {
	startsIn, endsIn = time.Second, 100*time.Millisecond
	if root := os.Getenv(rootEnv); root != "" {
		Root = root
	}
	switch {
	case filepath.Base(os.Args[0]) == "codex":
		os.Exit(codexfake.Main(os.Args[1:]))
	case len(os.Args) > 1 && os.Args[1] == shellArgument:
		shell(os.Args[2:])
	case len(os.Args) > 1 && (os.Args[1] == RunCommand || os.Args[1] == ServeCommand):
		os.Exit(Main(os.Args[1:]))
	}
	os.Exit(m.Run())
}

const pane = "%41"

const shellArgument = "test-shell"

// shell runs args as a shell with job control does: in front, as a job of its own. It notes the
// pid and how that ended, and has the terminal again after it.
//
// ⚠ WITHOUT ONE THE COMMAND WOULD LEAD THE SESSION, and with its end the system itself ends all
// that is in front.
func shell(args []string) {
	signal.Ignore(syscall.SIGTTOU)
	self, _ := os.Executable()
	job := exec.Command(self, args...)
	job.Stdin, job.Stdout, job.Stderr = os.Stdin, os.Stdout, os.Stderr
	job.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Foreground: true}
	if err := job.Start(); err != nil {
		os.Exit(1)
	}
	put := func(name string, value int) {
		path := filepath.Join(os.Getenv("HOME"), name)
		_ = os.WriteFile(path+".new", []byte(strconv.Itoa(value)), 0o600)
		_ = os.Rename(path+".new", path)
	}
	put("pid", job.Process.Pid)
	_ = job.Wait()
	_ = unix.IoctlSetPointerInt(0, unix.TIOCSPGRP, syscall.Getpgrp())
	put("code", job.ProcessState.ExitCode())
	time.Sleep(time.Minute)
}

// chat is one terminal in which a chat started Codex.
type chat struct {
	*testing.T
	root, home, work, state string
	command                 *exec.Cmd
	pid                     int
	screen                  *os.File
	before                  *unix.Termios
	// env is added to that of the command.
	env   []string
	ended chan struct{}
	mu    sync.Mutex
	shown []byte
}

func newChat(t *testing.T, mode string) *chat {
	t.Helper()
	// Not t.TempDir, whose path can be longer than a socket's may be.
	root, err := os.MkdirTemp("/tmp", "pdmux-own-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	c := &chat{T: t, root: root, home: filepath.Join(root, "home"), work: filepath.Join(root, "work"), state: filepath.Join(root, "state")}
	for _, dir := range []string{c.home, c.work, c.state, filepath.Join(root, "a b's")} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(self, c.program()); err != nil {
		t.Fatal(err)
	}
	c.write("mode", mode)
	was := Root
	Root = root
	t.Cleanup(func() { Root = was })
	return c
}

// program is where Codex is: at a path that a shell reads only in quotes.
func (c *chat) program() string { return filepath.Join(c.root, "a b's", "codex") }

func (c *chat) write(name, text string) {
	c.Helper()
	if err := os.WriteFile(filepath.Join(c.home, name), []byte(text), 0o600); err != nil {
		c.Fatal(err)
	}
}

// start runs the command in a terminal of its own, as a shell would.
func (c *chat) start(args ...string) {
	c.Helper()
	self, _ := os.Executable()
	c.command = exec.Command(self, append([]string{shellArgument, RunCommand}, args...)...)
	for _, name := range []string{"pid", "code"} {
		_ = os.Remove(filepath.Join(c.home, name))
	}
	c.command.Dir = c.work
	// ⚠ NO FOLDER OF THIS MACHINE ON THE PATH: nothing here may run a real Codex.
	c.command.Env = []string{"PATH=" + filepath.Dir(c.program()), "HOME=" + c.home, "CODEX_HOME=" + c.home, "PDMUX_STATE_DIR=" + c.state,
		rootEnv + "=" + c.root, "TMUX=" + c.root + "/s,1,0", "TMUX_PANE=" + pane, "GOCOVERDIR=" + c.root,
		// Built with -race, a program sleeps for a second before it exits, and startsIn is as long.
		"GORACE=atexit_sleep_ms=0"}
	c.command.Env = append(c.command.Env, c.env...)
	opened, err := pty.Start(c.command)
	if err != nil {
		c.Fatal(err)
	}
	// Another descriptor, which a read that waits does not keep open.
	fd, err := syscall.Dup(int(opened.Fd()))
	_ = opened.Close()
	if err != nil || syscall.SetNonblock(fd, true) != nil {
		c.Fatal("no terminal")
	}
	syscall.CloseOnExec(fd)
	screen := os.NewFile(uintptr(fd), "terminal")
	c.screen, c.ended = screen, make(chan struct{})
	c.before = c.modes()
	c.mu.Lock()
	c.shown = nil
	c.mu.Unlock()
	go func() {
		piece := make([]byte, 4096)
		for {
			n, err := screen.Read(piece)
			c.mu.Lock()
			c.shown = append(c.shown, piece[:n]...)
			c.mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	command, ended := c.command, c.ended
	go func() { defer close(ended); _ = command.Wait() }()
	c.Cleanup(func() {
		_ = command.Process.Kill()
		_ = screen.Close()
		<-ended
		// What a test that fails would leave on this machine.
		for pid := range c.running() {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	c.until("the command", func() bool { c.pid = c.number("pid"); return c.pid > 0 })
}

func (c *chat) number(name string) int {
	data, _ := os.ReadFile(filepath.Join(c.home, name))
	n, err := strconv.Atoi(string(data))
	if err != nil {
		return -1
	}
	return n
}

func (c *chat) kill(by syscall.Signal) { _ = syscall.Kill(c.pid, by) }

// terminal runs fn with the terminal's descriptor. ⚠ NOT Fd(), after which a read that waits
// keeps the terminal open for ever.
func (c *chat) terminal(fn func(fd int)) {
	c.Helper()
	raw, err := c.screen.SyscallConn()
	if err == nil {
		err = raw.Control(func(fd uintptr) { fn(int(fd)) })
	}
	if err != nil {
		c.Fatal(err)
	}
}

// modes are the terminal's, without the one that is no setting: macOS notes with PENDIN that what
// was typed is to be read again, and does so whenever a terminal leaves the raw mode.
func (c *chat) modes() (state *unix.Termios) {
	// TCGETS and TIOCGETA.
	get := map[string]uint{"linux": 0x5401, "darwin": 0x40487413}[runtime.GOOS]
	c.terminal(func(fd int) { state, _ = unix.IoctlGetTermios(fd, get) })
	if state != nil {
		state.Lflag &^= unix.PENDIN
	}
	return state
}

func (c *chat) text() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return string(c.shown)
}

func (c *chat) until(what string, done func() bool) {
	c.Helper()
	for wait := time.Now().Add(8 * time.Second); time.Now().Before(wait); time.Sleep(5 * time.Millisecond) {
		if done() {
			return
		}
	}
	c.Fatalf("timed out waiting for %s; the screen: %q", what, c.text())
}

func (c *chat) wait() {
	c.Helper()
	c.until("the end", func() bool { return errors.Is(syscall.Kill(c.pid, 0), syscall.ESRCH) })
}

func (c *chat) code(want int) {
	c.Helper()
	c.until("the exit code", func() bool { return c.number("code") >= 0 })
	if got := c.number("code"); got != want {
		c.Errorf("exit code %d, want %d", got, want)
	}
}

func (c *chat) starts() (all []codexfake.Started) {
	data, _ := os.ReadFile(filepath.Join(c.home, "starts"))
	for line := range strings.Lines(string(data)) {
		var one codexfake.Started
		if json.Unmarshal([]byte(line), &one) == nil {
			all = append(all, one)
		}
	}
	return all
}

// server and shown Codex of the last start, and the socket between them.
func (c *chat) pair() (server, codex codexfake.Started, socket string) {
	c.Helper()
	c.until("Codex", func() bool { return strings.Contains(c.text(), "ready") })
	all := c.starts()
	server, codex = all[len(all)-2], all[len(all)-1]
	socket = SocketOf(append([]string{"codex"}, server.Args...))
	if socket == "" || codex.Args[0] != "--remote" || codex.Args[1] != scheme+socket {
		c.Fatalf("started %q and %q", server.Args, codex.Args)
	}
	// Else that none is found later would show nothing.
	if running := c.running(); running[server.PID] == "" || running[codex.PID] == "" {
		c.Fatalf("not found among %v", running)
	}
	return server, codex, socket
}

// running are the processes of this chat, by its folder in their environment, the shell not among them.
func (c *chat) running() map[int]string {
	procs, _ := activity.Processes()
	table, ok := activity.Snapshot()
	if !ok {
		c.Fatal("no process table")
	}
	found := map[int]string{}
	for _, proc := range procs {
		if proc.Zombie || proc.PID == os.Getpid() {
			continue
		}
		if root, _ := activity.EnvOf(proc.PID, rootEnv); root != c.root {
			continue
		}
		if argv := table.Argv(proc.PID); !slices.Contains(argv, shellArgument) {
			found[proc.PID] = strings.Join(argv, " ")
		}
	}
	return found
}

// left is what stays of the chats of this root: processes, sockets, and the files behind them.
func (c *chat) left() (left []string) {
	for _, argv := range c.running() {
		left = append(left, argv)
	}
	for _, dir := range []string{Dir(), filepath.Join(c.home, "daemon")} {
		files, _ := os.ReadDir(dir)
		for _, file := range files {
			left = append(left, file.Name())
		}
	}
	return left
}

func TestOwnEnds(t *testing.T) {
	t.Run("[TC-PDCOORD-395] however a chat's Codex ends, five times over, no server and no socket stays", func(t *testing.T) {
		for _, test := range []struct {
			name, mode string
			end        func(c *chat, server codexfake.Started, socket string)
		}{
			{"quit", "", func(c *chat, _ codexfake.Started, _ string) { _, _ = c.screen.WriteString("/quit\r") }},
			{"the terminal closed", "", func(c *chat, _ codexfake.Started, _ string) { _ = c.screen.Close() }},
			{"the command killed", "", func(c *chat, _ codexfake.Started, _ string) { c.kill(syscall.SIGKILL) }},
			{"asked to end", "", func(c *chat, _ codexfake.Started, _ string) { c.kill(syscall.SIGTERM) }},
			{"the server's owner killed", "", func(c *chat, _ codexfake.Started, socket string) { c.owner(socket, syscall.SIGKILL) }},
			{"a server that does not listen to signals", "stubborn", func(c *chat, _ codexfake.Started, _ string) { c.kill(syscall.SIGKILL) }},
			{"such a server, and its owner killed", "stubborn", func(c *chat, _ codexfake.Started, socket string) { c.owner(socket, syscall.SIGKILL) }},
		} {
			for _, work := range []string{"", " works", " works defiant"} {
				t.Run(test.name+work, func(t *testing.T) {
					c := newChat(t, test.mode+work)
					times := 5
					if work != "" {
						times = 1
					}
					for range times {
						c.start(c.program())
						server, _, socket := c.pair()
						if work != "" {
							c.tasks(2)
						}
						test.end(c, server, socket)
						c.wait()
						c.until("nothing left", func() bool { return len(c.left()) == 0 })
					}
				})
			}
		}
	})

	t.Run("[TC-PDCOORD-395] a server whose command and owner were both killed ends with the next chat, five times over", func(t *testing.T) {
		c := newChat(t, "")
		c.start(c.program())
		for range 5 {
			_, _, socket := c.pair()
			both := append(withArg(ServeCommand, socket), c.pid)
			if len(both) != 2 {
				t.Fatalf("%v", both)
			}
			// Stopped first, so that neither sees the other go.
			for _, by := range []syscall.Signal{syscall.SIGSTOP, syscall.SIGKILL} {
				for _, pid := range both {
					_ = syscall.Kill(pid, by)
				}
			}
			c.wait()
			if len(withArg("--listen", scheme+socket)) != 1 {
				t.Fatal("the server ended by itself: this shows nothing")
			}
			_ = c.command.Process.Kill()
			c.start(c.program())
			c.until("the end of the one before", func() bool {
				_, err := os.Lstat(socket)
				return err != nil && len(withArg(scheme+socket)) == 0
			})
		}
		c.pair()
		_, _ = c.screen.WriteString("/quit\r")
		c.wait()
		c.until("nothing left", func() bool { return len(c.left()) == 0 })
	})

	t.Run("[TC-PDCOORD-395] what a chat left in a crash goes with the next one, and nobody else's socket does", func(t *testing.T) {
		c := newChat(t, "")
		daemon := filepath.Join(c.home, "daemon")
		if err := errors.Join(os.Mkdir(Dir(), 0o700), os.Mkdir(daemon, 0o700)); err != nil {
			t.Fatal(err)
		}
		gone := exec.Command(c.program(), "--version")
		if err := gone.Run(); err != nil {
			t.Fatal(err)
		}
		socket := func(name string, listens bool) string {
			path := filepath.Join(daemon, name)
			listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path})
			if err != nil {
				t.Fatal(err)
			}
			listener.SetUnlinkOnClose(false)
			if listens {
				t.Cleanup(func() { _ = listener.Close() })
			} else {
				_ = listener.Close()
			}
			return path
		}
		link := func(pid int, to, name string) string {
			path := filepath.Join(Dir(), strconv.Itoa(pid)+"-000"+name+".sock")
			if err := os.Symlink(to, path); err != nil {
				t.Fatal(err)
			}
			return path
		}
		dead := socket("dead", false)
		crashed := link(gone.Process.Pid, dead, "0")
		// A live process's, though nobody listens yet; and another Codex's in the shared folder.
		starting := link(os.Getpid(), filepath.Join(daemon, "soon"), "0")
		other, stale := socket("other", true), socket("other-stale", false)
		// Of a process that is gone too: one that somebody else serves, and one that leads to no
		// socket at all.
		served := link(gone.Process.Pid, socket("served", true), "1")
		precious := filepath.Join(c.home, "precious")
		c.write("precious", "not a socket")
		astray := link(gone.Process.Pid, precious, "2")
		c.start(c.program())
		c.pair()
		c.until("the crashed one gone", func() bool {
			_, one := os.Lstat(crashed)
			_, two := os.Lstat(dead)
			_, three := os.Lstat(astray)
			return one != nil && two != nil && three != nil
		})
		_, _ = c.screen.WriteString("/quit\r")
		c.wait()
		for _, path := range []string{starting, other, stale, served, precious} {
			if _, err := os.Lstat(path); err != nil {
				t.Errorf("%s went too", path)
			}
		}
	})

	t.Run("[TC-PDCOORD-396] when only the server ends, Codex is closed and the terminal is as it was", func(t *testing.T) {
		c := newChat(t, "")
		c.start(c.program())
		server, codex, _ := c.pair()
		c.names(codexfake.Thread, time.Now())
		_ = syscall.Kill(server.PID, syscall.SIGKILL)
		c.wait()
		if err := syscall.Kill(codex.PID, 0); err == nil {
			t.Error("Codex runs on")
		}
		if after := c.modes(); after == nil || *after != *c.before {
			t.Error("the terminal stays raw")
		}
		c.until("the last words", func() bool { return strings.Contains(c.text(), "resume") })
		text := c.text()
		at := strings.LastIndex(text, "\x1b[?1049l")
		if at < 0 || !strings.Contains(text, "\x1b[?25h") || !strings.Contains(text[at:], "server ended") || !strings.HasSuffix(text, c.resume(codexfake.Thread)) {
			t.Errorf("%q", text)
		}
		c.code(1)
		c.until("nothing left", func() bool { return len(c.left()) == 0 })
	})

	t.Run("[TC-PDCOORD-398] the last command on the screen goes on with the conversation without the server", func(t *testing.T) {
		for _, thread := range []string{codexfake.Thread, ""} {
			c := newChat(t, "")
			c.start(c.program())
			c.pair()
			if thread != "" {
				c.names(thread, time.Now())
			}
			_, _ = c.screen.WriteString("/quit\r")
			c.wait()
			c.until("the last words", func() bool { return strings.HasSuffix(c.text(), c.resume(thread)) })
			c.code(0)
			// The server's owner leaves the screen to the command, which has Codex's own end here.
			if strings.Contains(c.text(), tidy) {
				t.Errorf("put back twice: %q", c.text())
			}
		}
	})
}

// tasks is each process of the command that the server runs, by its kind, once there are n.
func (c *chat) tasks(n int) (pids map[string]int) {
	c.Helper()
	c.until("the work", func() bool {
		pids = map[string]int{}
		data, _ := os.ReadFile(filepath.Join(c.home, "work"))
		for line := range strings.Lines(string(data)) {
			var one codexfake.Work
			if json.Unmarshal([]byte(line), &one) == nil {
				pids[one.Kind] = one.PID
			}
		}
		return len(pids) == n
	})
	_ = os.Remove(filepath.Join(c.home, "work"))
	return pids
}

// withArg are the processes that were started with exactly these among their arguments, one
// behind the other.
func withArg(args ...string) (pids []int) {
	procs, _ := activity.Processes()
	for _, proc := range procs {
		argv := activity.ArgvOf(proc.PID)
		for at := range argv {
			if !proc.Zombie && len(argv)-at >= len(args) && slices.Equal(argv[at:at+len(args)], args) {
				pids = append(pids, proc.PID)
				break
			}
		}
	}
	return pids
}

// owner signals the process that owns the server of socket.
func (c *chat) owner(socket string, by syscall.Signal) {
	c.Helper()
	pids := withArg(ServeCommand, socket)
	if len(pids) != 1 {
		c.Fatalf("%d owners", len(pids))
	}
	_ = syscall.Kill(pids[0], by)
}

// restored checks that the terminal is as it was, its screen and its keys.
func (c *chat) restored() {
	c.Helper()
	c.until("the screen", func() bool { return strings.Contains(c.text(), tidy) })
	if after := c.modes(); after == nil || *after != *c.before {
		c.Error("the terminal stays raw")
	}
}

func TestOwnSignals(t *testing.T) {
	t.Run("[TC-PDCOORD-405] the terminal is as it was when Codex or its command ends by a signal", func(t *testing.T) {
		for _, test := range []struct {
			name, mode string
			code       int
			end        func(c *chat, server, codex codexfake.Started)
		}{
			{"the command asked to end", "", 128 + 15, func(c *chat, _, _ codexfake.Started) { c.kill(syscall.SIGTERM) }},
			{"and a Codex that says it ended by itself", "polite", 128 + 15, func(c *chat, _, _ codexfake.Started) { c.kill(syscall.SIGTERM) }},
			{"the command hung up", "", 128 + 1, func(c *chat, _, _ codexfake.Started) { c.kill(syscall.SIGHUP) }},
			{"Codex killed", "", 128 + 9, func(_ *chat, _, codex codexfake.Started) { _ = syscall.Kill(codex.PID, syscall.SIGKILL) }},
			{"the server killed, and a Codex that says it ended by itself", "polite", 1, func(_ *chat, server, _ codexfake.Started) { _ = syscall.Kill(server.PID, syscall.SIGKILL) }},
		} {
			t.Run(test.name, func(t *testing.T) {
				c := newChat(t, test.mode)
				c.start(c.program())
				server, codex, _ := c.pair()
				if during := c.modes(); during == nil || *during == *c.before {
					t.Fatal("the terminal was never raw: this shows nothing")
				}
				test.end(c, server, codex)
				c.wait()
				c.restored()
				c.until("the last words", func() bool { return strings.HasSuffix(c.text(), c.resume("")) })
				c.code(test.code)
				c.until("nothing left", func() bool { return len(c.left()) == 0 })
			})
		}
	})

	t.Run("[TC-PDCOORD-405] when the command is killed, the owner of the server puts the screen back", func(t *testing.T) {
		// The keys are the shell's to put back, which has the terminal by then.
		c := newChat(t, "")
		c.start(c.program())
		c.pair()
		c.kill(syscall.SIGKILL)
		c.wait()
		c.until("the screen", func() bool { return strings.HasSuffix(c.text(), tidy) })
		c.until("nothing left", func() bool { return len(c.left()) == 0 })
	})

	t.Run("[TC-PDCOORD-405] so it does when Codex ended before anybody looked", func(t *testing.T) {
		// As on macOS, which wakes Codex when the shell takes the terminal back.
		c := newChat(t, "")
		c.start(c.program())
		_, codex, _ := c.pair()
		// Stopped, the command cannot see Codex go.
		c.kill(syscall.SIGSTOP)
		_ = syscall.Kill(codex.PID, syscall.SIGKILL)
		c.until("the end of Codex", func() bool { return c.running()[codex.PID] == "" })
		c.kill(syscall.SIGKILL)
		c.wait()
		c.until("the screen", func() bool { return strings.HasSuffix(c.text(), tidy) })
		c.until("nothing left", func() bool { return len(c.left()) == 0 })
	})

	t.Run("[TC-PDCOORD-405] Ctrl+C while the server is waited for ends it all, and no Codex starts", func(t *testing.T) {
		c := newChat(t, "deaf")
		c.start(c.program())
		c.until("the server", func() bool { return len(c.starts()) == 1 })
		_, _ = c.screen.WriteString("\x03")
		c.wait()
		c.code(128 + 2)
		if all := c.starts(); len(all) != 1 {
			t.Errorf("started %+v", all)
		}
		if after := c.modes(); after == nil || *after != *c.before {
			t.Error("the terminal is not as it was")
		}
		c.until("nothing left", func() bool { return len(c.left()) == 0 })
	})

	t.Run("[TC-PDCOORD-395] a server whose owner is killed before it listens does not stay", func(t *testing.T) {
		c := newChat(t, "deaf")
		c.start(c.program())
		c.until("the server", func() bool { return len(c.starts()) == 1 })
		c.owner(strings.TrimPrefix(c.starts()[0].Args[2], scheme), syscall.SIGKILL)
		c.wait()
		c.alone([]string{"--no-daemon"})
	})

	t.Run("[TC-PDCOORD-395] a server whose owner does not answer ends all the same", func(t *testing.T) {
		c := newChat(t, "")
		c.start(c.program())
		_, _, socket := c.pair()
		c.owner(socket, syscall.SIGSTOP)
		_, _ = c.screen.WriteString("/quit\r")
		c.wait()
		if pids := withArg("--listen", scheme+socket); len(pids) > 0 {
			t.Error("the server runs on")
		}
		// The system may have done so itself, as nobody is left to.
		for _, pid := range withArg(ServeCommand, socket) {
			_ = syscall.Kill(pid, syscall.SIGCONT)
		}
		c.until("nothing left", func() bool { return len(c.left()) == 0 })
	})

	t.Run("[TC-PDCOORD-395] a server that waits for its turn is asked again, and ends by itself", func(t *testing.T) {
		c := newChat(t, "patient")
		c.start(c.program())
		c.pair()
		_, _ = c.screen.WriteString("/quit\r")
		c.wait()
		if said, _ := os.ReadFile(filepath.Join(c.home, "ended")); string(said) != "2\n" {
			t.Errorf("ended after being asked %q times", said)
		}
	})

	t.Run("[TC-PDCOORD-395] a signal meant for everything in front does not take the server from Codex", func(t *testing.T) {
		c := newChat(t, "")
		c.start(c.program())
		_, codex, socket := c.pair()
		for _, by := range []syscall.Signal{syscall.SIGINT, syscall.SIGQUIT, syscall.SIGTERM, syscall.SIGHUP} {
			c.owner(socket, by)
			time.Sleep(100 * time.Millisecond)
		}
		c.owner(socket, 0)
		if err := syscall.Kill(codex.PID, 0); err != nil {
			t.Error("Codex ended")
		}
		_, _ = c.screen.WriteString("/quit\r")
		c.wait()
		c.code(0)
	})
}

func TestOwnLastWords(t *testing.T) {
	t.Run("[TC-PDCOORD-404] who quits is told that work under way ended too", func(t *testing.T) {
		c := newChat(t, "works")
		c.start(c.program())
		c.pair()
		c.tasks(2)
		_, _ = c.screen.WriteString("/quit\r")
		c.wait()
		if left := c.left(); len(left) > 0 {
			t.Errorf("runs on: %q", left)
		}
		c.says(ended)
	})

	t.Run("[TC-PDCOORD-395] [TC-PDCOORD-404] what a command left behind in its group ends too, before that is said", func(t *testing.T) {
		c := newChat(t, "works orphan")
		c.start(c.program())
		c.pair()
		tasks := c.tasks(2)
		if parent, _ := activity.ParentOf(tasks["orphan"]); parent == tasks["command"] {
			t.Fatal("not an orphan: this shows nothing")
		}
		_, _ = c.screen.WriteString("/quit\r")
		c.wait()
		if left := c.left(); len(left) > 0 {
			t.Errorf("runs on: %q", left)
		}
		c.says(ended)
	})

	t.Run("[TC-PDCOORD-395] [TC-PDCOORD-404] the shell's process group is not ended, whoever is in it", func(t *testing.T) {
		c := newChat(t, "works astray")
		c.start(c.program())
		c.pair()
		tasks := c.tasks(2)
		_, _ = c.screen.WriteString("/quit\r")
		c.wait()
		c.says(mayGoOn)
		// The shell notes it.
		c.code(0)
		if c.running()[tasks["command"]] == "" {
			t.Error("the group was ended")
		}
	})

	t.Run("[TC-PDCOORD-404] with nothing to signal nobody waits, and is told that it may go on", func(t *testing.T) {
		c := newChat(t, "helps")
		c.start(c.program())
		_, _, socket := c.pair()
		helper := c.tasks(1)["helper"]
		// Called here, for a wait that cannot be missed.
		was := endsIn
		endsIn = 4 * time.Second
		defer func() { endsIn = was }()
		began := time.Now()
		if end(socket) {
			t.Error("said to have ended")
		}
		if took := time.Since(began); took > endsIn/2 {
			t.Errorf("it took %s", took)
		}
		c.wait()
		c.says(mayGoOn)
		if c.running()[helper] == "" {
			t.Error("the helper ended: this shows nothing")
		}
	})

	t.Run("[TC-PDCOORD-404] who quits is not told so of what goes on", func(t *testing.T) {
		for how, end := range map[string]func(c *chat, server int){
			// One that left its command on purpose goes on as without a server.
			"a daemon": func(c *chat, _ int) { _, _ = c.screen.WriteString("/quit\r") },
			// Nobody can tell any more what it ran.
			"the server killed": func(_ *chat, server int) { _ = syscall.Kill(server, syscall.SIGKILL) },
		} {
			t.Run(how, func(t *testing.T) {
				c := newChat(t, "works daemon")
				c.start(c.program())
				server, _, _ := c.pair()
				tasks := c.tasks(3)
				end(c, server.PID)
				c.wait()
				c.says(mayGoOn)
				left := c.running()
				if left[tasks["daemon"]] == "" {
					t.Error("the daemon was ended")
				}
				if how == "a daemon" && len(left) != 1 {
					t.Errorf("runs on: %v", left)
				}
			})
		}
	})

	t.Run("[TC-PDCOORD-395] a process that got the number of an ended one is not ended", func(t *testing.T) {
		other := exec.Command("/bin/sleep", "60")
		other.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := other.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = other.Process.Kill(); _ = other.Wait() }()
		pid := other.Process.Pid
		start, err := activity.Started(pid)
		if err != nil || start == "" {
			t.Fatalf("%q, %v", start, err)
		}
		w := work{seen: map[int]string{pid: start}, groups: map[int]bool{pid: true}}
		if groups, alive := w.left(); !alive || !slices.Equal(groups[pid], []int{pid}) {
			t.Fatalf("not found: %v", groups)
		}
		w.seen[pid] = "earlier"
		if groups, alive := w.left(); alive || len(groups) > 0 {
			t.Errorf("taken for the one before: %v", groups)
		}
		if _, ok := w.look(); !ok || w.seen[pid] != "earlier" {
			t.Errorf("a look took it for the one before: %v", w.seen)
		}
	})

	t.Run("[TC-PDCOORD-395] what a command started after the server went is ended with it", func(t *testing.T) {
		sleep := func(group int) (pid int, kill func()) {
			command := exec.Command("/bin/sleep", "60")
			command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pgid: group}
			if err := command.Start(); err != nil {
				t.Fatal(err)
			}
			return command.Process.Pid, func() { _ = command.Process.Kill(); _ = command.Wait() }
		}
		first, killFirst := sleep(0)
		defer killFirst()
		start, err := activity.Started(first)
		if err != nil {
			t.Fatal(err)
		}
		w := work{seen: map[int]string{first: start}, groups: map[int]bool{first: true}}
		later, killLater := sleep(first)
		defer killLater()
		if groups, _ := w.left(); len(groups[first]) != 2 {
			t.Fatalf("%v", groups)
		}
		killFirst()
		if groups, alive := w.left(); !alive || !slices.Equal(groups[first], []int{later}) {
			t.Errorf("lost with the first process: %v, %v", groups, alive)
		}
	})

	t.Run("[TC-PDCOORD-404] an earlier conversation of the terminal is not the one to go on with", func(t *testing.T) {
		c := newChat(t, "")
		c.names(codexfake.Thread, time.Now().Add(-time.Second))
		c.start(c.program())
		c.pair()
		_, _ = c.screen.WriteString("/quit\r")
		c.wait()
		c.until("the last words", func() bool { return strings.HasSuffix(c.text(), c.resume("")) })
	})
}

const (
	ended   = "and so did any command it was still running."
	mayGoOn = "may still be running."
)

// says checks what the last words say of the server's work.
func (c *chat) says(want string) {
	c.Helper()
	c.until("the last words", func() bool { return strings.HasSuffix(c.text(), c.resume("")) })
	if text := c.text(); !strings.Contains(text, want) || strings.Contains(text, ended) && strings.Contains(text, mayGoOn) {
		c.Errorf("%q", text)
	}
}

// names has the hooks of this terminal name the conversation, as those of the server do.
func (c *chat) names(thread string, when time.Time) {
	c.Helper()
	key, ok := activity.KeyFromEnv(func(name string) string {
		return map[string]string{"TMUX": c.root + "/s,1,0", "TMUX_PANE": pane}[name]
	})
	if !ok {
		c.Fatal("no key")
	}
	// The records are kept by the home, and this one is the test's.
	c.Setenv("HOME", c.home)
	now := when.UnixMilli()
	if err := (&activity.HookStore{Dir: activity.DefaultHookDir()}).Write(key, activity.HookRecord{Adapter: "codex", State: activity.StateIdle, PID: 600, Conversation: thread, ConversationAt: now, At: now}); err != nil {
		c.Fatal(err)
	}
}

// resume is how the last command ends the screen.
func (c *chat) resume(thread string) string {
	line, _ := activity.CommandLine(append([]string{c.program(), "resume"}, strings.Fields(thread)...), "")
	return "run:\r\n  " + line + "\r\n"
}

func TestOwnStarts(t *testing.T) {
	chosen := []string{"-m", "other-model", "-c", "model_reasoning_effort=high", "--sandbox", "workspace-write"}

	t.Run("[TC-PDCOORD-394] Codex gets what was chosen, and its server runs in the same terminal and folder", func(t *testing.T) {
		c := newChat(t, "")
		c.start(append([]string{c.program()}, chosen...)...)
		server, codex, _ := c.pair()
		if !slices.Equal(codex.Args[2:], chosen) {
			t.Errorf("started with %q", codex.Args)
		}
		work, _ := filepath.EvalSymlinks(c.work)
		for _, one := range []codexfake.Started{server, codex} {
			if dir, _ := filepath.EvalSymlinks(one.Dir); one.Pane != pane || dir != work || one.PGID != c.pid {
				t.Errorf("%+v, not of group %d in %s", one, c.pid, work)
			}
		}
		c.terminal(func(fd int) {
			if group, err := unix.IoctlGetInt(fd, unix.TIOCGPGRP); err != nil || group != server.PGID {
				t.Errorf("in front is %d (%v)", group, err)
			}
		})
	})

	t.Run("[TC-PDCOORD-400] nobody but the account can reach the socket", func(t *testing.T) {
		c := newChat(t, "")
		c.start(c.program())
		_, _, socket := c.pair()
		if info, err := os.Stat(filepath.Dir(socket)); err != nil || info.Mode().Perm() != 0o700 {
			t.Errorf("%v, %v", info, err)
		}
		if len(socket) > 104 {
			t.Errorf("%q is too long for macOS", socket)
		}
	})

	t.Run("[TC-PDCOORD-397] without a server to be had Codex starts as it did before, and nothing is left", func(t *testing.T) {
		for name, test := range map[string]struct {
			mode    string
			prepare func(c *chat)
		}{
			"an older Codex":                 {mode: "old"},
			"a server that does not start":   {mode: "refuses"},
			"a server that does not listen":  {mode: "deaf"},
			"a folder that others can enter": {prepare: func(c *chat) { _ = os.Mkdir(Dir(), 0o700); _ = os.Chmod(Dir(), 0o755) }},
			"a folder that is a link":        {prepare: func(c *chat) { _ = os.Symlink(c.work, Dir()) }},
		} {
			t.Run(name, func(t *testing.T) {
				c := newChat(t, test.mode)
				if test.prepare != nil {
					test.prepare(c)
				}
				began := time.Now()
				c.start(append([]string{c.program()}, chosen...)...)
				c.wait()
				if took := time.Since(began); took > 4*time.Second {
					t.Errorf("it took %s", took)
				}
				c.alone(append(slices.Clone(chosen), "--no-daemon"))
			})
		}
	})

	t.Run("[TC-PDCOORD-401] where Codex has to ask if the folder is to be trusted, it starts as before and asks", func(t *testing.T) {
		trusted := func(folder, level string) string {
			data, _ := json.Marshal(map[string]any{"config": map[string]any{"projects": map[string]any{folder: map[string]any{"trust_level": level}}}, "layers": []any{}})
			return string(data)
		}
		git := func(c *chat) {
			_ = os.Mkdir(filepath.Join(c.root, ".git"), 0o700)
			_ = os.WriteFile(filepath.Join(c.root, ".git", "HEAD"), nil, 0o600)
		}
		// The test's own folder can be behind a link: /tmp is one on macOS.
		real := func(c *chat) string { root, _ := filepath.EvalSymlinks(c.root); return root }
		link := func(c *chat) string {
			path := filepath.Join(c.root, "link")
			_ = os.Symlink(real(c), path)
			return path
		}
		put := func(path, text string) {
			_ = os.MkdirAll(filepath.Dir(path), 0o700)
			if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		// What "git worktree add" writes, with the repository named as main names it, then changed.
		worktree := func(change func(c *chat, own string)) func(c *chat) string {
			return func(c *chat) string {
				own := filepath.Join(real(c), "main", ".git", "worktrees", "work")
				put(filepath.Join(real(c), "main", ".git", "HEAD"), "")
				put(filepath.Join(own, "gitdir"), filepath.Join(real(c), "work", ".git")+"\n")
				put(filepath.Join(own, "commondir"), "../..\n")
				put(filepath.Join(c.work, ".git"), "gitdir: "+own+"\n")
				if change != nil {
					change(c, own)
				}
				return trusted(filepath.Join(real(c), "main"), "trusted")
			}
		}
		for name, test := range map[string]struct {
			prepare func(c *chat) string
			asks    bool
		}{
			"no repository":        {func(c *chat) string { return "" }, false},
			"a repository":         {func(c *chat) string { git(c); return "" }, true},
			"another is trusted":   {func(c *chat) string { git(c); return trusted("/elsewhere", "trusted") }, true},
			"its top is trusted":   {func(c *chat) string { git(c); return trusted(real(c), "trusted") }, false},
			"it is said to be not": {func(c *chat) string { git(c); return trusted(real(c), "untrusted") }, false},
			// Codex goes by the folder that the system says it is in.
			"a link to it is trusted, and the shell went through that": {func(c *chat) string {
				git(c)
				c.env = []string{"PWD=" + filepath.Join(link(c), "work")}
				return trusted(link(c), "trusted")
			}, true},
			"it is trusted, and the shell went through a link": {func(c *chat) string {
				git(c)
				c.env = []string{"PWD=" + filepath.Join(link(c), "work")}
				return trusted(real(c), "trusted")
			}, false},
			"an empty .git": {func(c *chat) string { _ = os.Mkdir(filepath.Join(c.root, ".git"), 0o700); return "" }, false},
			"settings of its own": {func(c *chat) string {
				return `{"config":{},"layers":[{"name":{"type":"user"}},{"name":{"type":"project"}}]}`
			}, true},
			"the settings of the user":    {func(c *chat) string { return `{"config":{},"layers":[{"name":{"type":"user"}}]}` }, false},
			"a worktree of a trusted one": {worktree(nil), false},
			"a worktree that names a trusted one by a link": {worktree(func(c *chat, _ string) {
				put(filepath.Join(c.work, ".git"), "gitdir: "+link(c)+"/main/.git/worktrees/work\n")
			}), false},
			"a worktree that names it from where it is": {worktree(func(c *chat, own string) {
				put(filepath.Join(c.work, ".git"), "gitdir: ../main/.git/worktrees/work\n")
				put(filepath.Join(own, "gitdir"), "../../../../work/.git\n")
			}), false},
			"a worktree of a trusted one whose .git is elsewhere": {worktree(func(c *chat, own string) {
				// The main folder is the one around the git folder, for Codex as well.
				_ = os.Rename(filepath.Join(c.root, "main", ".git"), filepath.Join(c.root, "main", "store"))
				put(filepath.Join(c.root, "main", ".git"), "gitdir: store\n")
				put(filepath.Join(c.work, ".git"), "gitdir: "+real(c)+"/main/store/worktrees/work\n")
			}), false},
			// Whoever made the folder wrote its .git file, and the trusted repository knows nothing of it.
			"a .git file that names a worktree there is not": {worktree(func(_ *chat, own string) { _ = os.RemoveAll(own) }), true},
			"one that names another's worktree": {worktree(func(c *chat, own string) {
				put(filepath.Join(own, "gitdir"), filepath.Join(real(c), "other", ".git")+"\n")
				_ = os.Mkdir(filepath.Join(c.root, "other"), 0o700)
			}), true},
			"one that names a worktree without its folder": {worktree(func(_ *chat, own string) { _ = os.Remove(filepath.Join(own, "gitdir")) }), true},
			"one whose folder is named without .git":       {worktree(func(c *chat, own string) { put(filepath.Join(own, "gitdir"), filepath.Join(real(c), "work", "git")) }), true},
			"one that names a worktree without a commondir": {worktree(func(_ *chat, own string) {
				_ = os.Remove(filepath.Join(own, "commondir"))
			}), true},
			"one of another common folder": {worktree(func(_ *chat, own string) { put(filepath.Join(own, "commondir"), "..\n") }), true},
			"one that names no worktrees folder": {worktree(func(c *chat, own string) {
				other := filepath.Join(filepath.Dir(filepath.Dir(own)), "modules")
				_ = os.Rename(filepath.Dir(own), other)
				put(filepath.Join(c.work, ".git"), "gitdir: "+filepath.Join(other, "work"))
			}), true},
			"a .git that is a link": {worktree(func(c *chat, _ string) {
				_ = os.Rename(filepath.Join(c.work, ".git"), filepath.Join(c.work, "git"))
				_ = os.Symlink("git", filepath.Join(c.work, ".git"))
			}), true},
			"one that names its worktree by a link": {worktree(func(c *chat, own string) {
				_ = os.Symlink("work", own+"-link")
				put(filepath.Join(c.work, ".git"), "gitdir: "+own+"-link\n")
			}), true},
			"one larger than Codex reads": {worktree(func(c *chat, own string) {
				put(filepath.Join(c.work, ".git"), "gitdir: "+own+strings.Repeat("\n", 64<<10))
			}), true},
			"a trusted folder that has another git folder": {worktree(func(c *chat, _ string) {
				// The worktree is whole, and of a repository beside the trusted folder's own.
				_ = os.Rename(filepath.Join(c.root, "main", ".git"), filepath.Join(c.root, "main", "store"))
				put(filepath.Join(c.root, "main", ".git", "HEAD"), "")
				put(filepath.Join(c.work, ".git"), "gitdir: "+real(c)+"/main/store/worktrees/work\n")
			}), true},
			"a trusted folder that has none": {worktree(func(c *chat, _ string) {
				_ = os.Rename(filepath.Join(c.root, "main", ".git"), filepath.Join(c.root, "main", "store"))
				put(filepath.Join(c.work, ".git"), "gitdir: "+real(c)+"/main/store/worktrees/work\n")
			}), true},
		} {
			t.Run(name, func(t *testing.T) {
				c := newChat(t, "")
				c.write("trust.json", test.prepare(c))
				c.start(c.program())
				if !test.asks {
					c.pair()
					return
				}
				c.wait()
				c.alone([]string{"--no-daemon"})
			})
		}
	})
}

// alone checks that the last Codex was started with args and no server is left.
func (c *chat) alone(args []string) {
	c.Helper()
	all := c.starts()
	if len(all) == 0 || !slices.Equal(all[len(all)-1].Args, args) || all[len(all)-1].PID != c.pid {
		c.Errorf("started %+v", all)
	}
	c.until("nothing left", func() bool { return len(c.left()) == 0 })
}

func TestOwnSocket(t *testing.T) {
	t.Run("[TC-PDCOORD-401] only a server that a chat started is taken for one", func(t *testing.T) {
		c := newChat(t, "")
		if err := ownDir(); err != nil {
			t.Fatal(err)
		}
		own := filepath.Join(Dir(), "7-ab.sock")
		for _, test := range []struct {
			argv []string
			want string
		}{
			{[]string{"/x/codex", "app-server", "--listen", scheme + own}, own},
			{[]string{"/x/codex", "app-server", "--listen", scheme + c.root + "/a.sock"}, ""},
			{[]string{"/x/codex", "app-server", "--listen", "ws://127.0.0.1:1"}, ""},
			{[]string{"/x/codex", "app-server"}, ""},
			{[]string{"/x/codex", "--remote", scheme + own}, ""},
			{[]string{"codex", "--no-daemon"}, ""},
			{nil, ""},
		} {
			if got := SocketOf(test.argv); got != test.want {
				t.Errorf("%q: %q", test.argv, got)
			}
		}
		_ = os.Chmod(Dir(), 0o770)
		if got := SocketOf([]string{"codex", "app-server", "--listen", scheme + own}); got != "" {
			t.Error("[TC-PDCOORD-400] a socket that others can reach is used")
		}
	})
}
