//go:build !windows

package codexown

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/term"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// A test shortens them.
var (
	// startsIn is how long the server may take until it listens. After that Codex starts without.
	startsIn = 5 * time.Second
	// endsIn is how long a program may take to end after each signal.
	endsIn = time.Second
)

// Main runs RunCommand or ServeCommand with what follows it, and answers the exit code.
func Main(args []string) int {
	switch {
	case len(args) >= 2 && args[0] == RunCommand:
		return run(args[1:])
	case len(args) == 3 && args[0] == ServeCommand:
		return serve(args[1], args[2])
	}
	fmt.Fprintln(os.Stderr, "pdmux-agent: this command is for pdmux's chat, which types it")
	return 2
}

// run is Codex with a server of its own, or as it was started before there was one.
func run(words []string) int {
	program, err := exec.LookPath(words[0])
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s: command not found\n", words[0])
		return 127
	}
	began := time.Now()
	stdin := int(os.Stdin.Fd())
	modes, _ := term.GetState(stdin)
	signals := make(chan os.Signal, 8)
	signal.Notify(signals, syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT, syscall.SIGTERM)

	server, by := open(program, signals)
	if by != nil {
		return stoppedBy(by)
	}
	if server == nil {
		// In place of this process, so that nothing differs from a Codex typed that way.
		err := syscall.Exec(program, append(append([]string{}, words...), "--no-daemon"), os.Environ())
		fmt.Fprintf(os.Stderr, "%s: %v\n", words[0], err)
		return 126
	}

	codex := exec.Command(program, append([]string{"--remote", scheme + server.socket}, words[1:]...)...)
	codex.Stdin, codex.Stdout, codex.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := codex.Start(); err != nil {
		server.close()
		fmt.Fprintf(os.Stderr, "%s: %v\n", words[0], err)
		return 126
	}
	ended := make(chan struct{})
	go func() { defer close(ended); _ = codex.Wait() }()
	// What a run that was killed left behind. Now, so that Codex does not wait for it.
	go sweep()

	gone, lost, all := server.gone, false, false
	for waiting := true; waiting; {
		select {
		case <-ended:
			waiting = false
		case <-gone:
			// ⚠ IT IS NOT STARTED AGAIN: Codex reconnects, and the conversation stays
			// unavailable (0.180.0). Left alone it tries for ever.
			gone, lost = nil, true
			all = end(server.socket)
		case signaled := <-signals:
			// Ctrl+C reaches Codex by the terminal, and it is Codex's to answer.
			if signaled == syscall.SIGHUP || signaled == syscall.SIGTERM {
				// The server ends with it now, and is not what was lost.
				by, gone = signaled, nil
				all = server.close()
			}
		}
	}
	// Before the server ends: its last hook takes the record away.
	conversation := lastConversation(began)
	all = server.close() || all
	status, _ := codex.ProcessState.Sys().(syscall.WaitStatus)
	if modes != nil && (lost || by != nil || status.Signaled()) {
		_ = term.Restore(stdin, modes)
		fmt.Fprint(os.Stdout, tidy)
	}
	resume := []string{words[0], "resume"}
	if conversation != "" {
		resume = append(resume, conversation)
	}
	line, _ := activity.CommandLine(resume, "")
	why := "This conversation's own server ended with it"
	if lost {
		why = "Codex's own server ended, so Codex was closed"
	}
	if all {
		why += ", and so did any command it was still running."
	} else {
		why += ".\nSomething that it had started may still be running."
	}
	if !lost {
		why += "\nA command above that names unix:// no longer works."
	}
	fmt.Fprintf(os.Stderr, "\n%s\nTo go on with the conversation, run:\n  %s\n", why, line)
	switch {
	case by != nil:
		return stoppedBy(by)
	case lost:
		return 1
	case status.Signaled():
		return stoppedBy(status.Signal())
	}
	return codex.ProcessState.ExitCode()
}

func stoppedBy(by os.Signal) int {
	if number, ok := by.(syscall.Signal); ok {
		return 128 + int(number)
	}
	return 1
}

// tidy turns off what a Codex that was ended may have left on in the terminal: the key protocol,
// reports of the mouse, focus and pastes, a hidden cursor and colours, and at last its screen.
//
// ⚠ THE CURSOR IS SAVED BEFORE THAT: a terminal that is on its own screen already may still go
// back to where the cursor was last saved, and this is where it is.
const tidy = "\x1b[<u\x1b[>4;0m\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?2026l\x1b[?25h\x1b[0m\x1b7\x1b[?1049l\x1b[J"

// lastConversation is the one the hooks last named in this terminal since then, "" for none.
func lastConversation(since time.Time) string {
	key, ok := activity.KeyFromEnv(os.Getenv)
	if !ok {
		return ""
	}
	record, ok := (&activity.HookStore{Dir: activity.DefaultHookDir()}).Read(key)
	if !ok || record.Adapter != "codex" || record.ConversationAt < since.UnixMilli() || !activity.LaunchValue.MatchString(record.Conversation) {
		return ""
	}
	return record.Conversation
}

// ownServer is the server of this terminal, as run sees it.
type ownServer struct {
	socket string
	// line is open for as long as this process lives; its end is what tells serve to end, and a
	// word before that says that this process does it.
	line io.WriteCloser
	// gone is closed when serve ended, and with it the server.
	gone   chan struct{}
	keeper *exec.Cmd
}

// open starts a server and waits until it listens. nil is that there is none to be had, or by
// a signal that came meanwhile.
func open(program string, signals <-chan os.Signal) (server *ownServer, by os.Signal) {
	self, err := os.Executable()
	if err != nil || ownDir() != nil {
		return nil, nil
	}
	random := make([]byte, 4)
	_, _ = rand.Read(random)
	socket := filepath.Join(Dir(), fmt.Sprintf("%d-%x.sock", os.Getpid(), random))
	keeper := exec.Command(self, ServeCommand, socket, program)
	line, err := keeper.StdinPipe()
	if err != nil {
		return nil, nil
	}
	if err := keeper.Start(); err != nil {
		return nil, nil
	}
	gone := make(chan struct{})
	go func() { defer close(gone); _ = keeper.Wait() }()
	server = &ownServer{socket: socket, line: line, gone: gone, keeper: keeper}

	ctx, cancel := context.WithTimeout(context.Background(), startsIn)
	defer cancel()
	// Beside the start, not before it: asking takes as long as the server does.
	enough := make(chan bool, 1)
	go func() {
		ask := exec.CommandContext(ctx, program, "--version")
		// What it left behind may hold its output open.
		ask.WaitDelay = endsIn
		said, err := ask.Output()
		enough <- err == nil && newEnough(string(said))
	}()
	// Whether Codex would ask about the folder, once the server listens.
	free := make(chan bool, 1)
	go func() {
		for !answers(socket) {
			select {
			case <-ctx.Done():
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
		cwd, err := os.Getwd()
		if err != nil {
			free <- false
			return
		}
		asks, err := asksTrust(ctx, socket, cwd)
		free <- err == nil && !asks
	}()
	for open := 2; open > 0; open-- {
		yes := false
		select {
		case yes = <-enough:
		case yes = <-free:
		case <-server.gone:
		case <-ctx.Done():
		case by := <-signals:
			server.close()
			return nil, by
		}
		if !yes {
			server.close()
			return nil, nil
		}
	}
	return server, nil
}

// close ends the server and waits until nothing of it is left. all is what end says of it.
func (s *ownServer) close() (all bool) {
	_, _ = s.line.Write([]byte{'\n'})
	_ = s.line.Close()
	select {
	case <-s.gone:
		all = s.keeper.ProcessState.Success()
	// Longer than end takes at most.
	case <-time.After(7 * endsIn):
	}
	// serve did both, unless it was killed.
	all = end(s.socket) || all
	remove(s.socket)
	return all
}

// serve runs the server until that ends or the process that started this one does. 0 is that
// all it ran ended too (end).
//
// ⚠ A PROCESS OF ITS OWN, FOR ONE CASE: run may be killed, and then nothing in it can end the
// server. Linux can signal a child when its parent ends (Pdeathsig) and macOS cannot, so both
// take what both have: the end of a pipe that only run holds. It takes the socket away too,
// which a signal would not.
func serve(socket, program string) int {
	// Caught and dropped: what ends the terminal ends run, and that is what this one waits for.
	// Not ignored, as the server would inherit that.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGHUP, syscall.SIGINT, syscall.SIGQUIT, syscall.SIGTERM)
	server := exec.Command(program, "app-server", "--listen", scheme+socket)
	if err := server.Start(); err != nil {
		return 1
	}
	ended, alone := make(chan struct{}), make(chan bool, 1)
	go func() { defer close(ended); _ = server.Wait() }()
	go func() { said, _ := io.ReadAll(os.Stdin); alone <- len(said) == 0 }()
	all := false
	select {
	case <-ended:
		// By itself or killed: nobody looked at what it ran.
	case killed := <-alone:
		// Codex too, when run was killed: it would try to reconnect for ever.
		all = end(socket)
		// ⚠ NOT ASKED OF CODEX, whether it is there: macOS wakes who reads the terminal when the
		// shell takes that back, and Codex can have ended of it by now, its screen left on.
		if killed {
			// Nobody else is left to do it. The shell has the terminal by now.
			signal.Ignore(syscall.SIGTTOU)
			if screen, err := os.OpenFile("/dev/tty", os.O_WRONLY, 0); err == nil {
				_, _ = screen.WriteString(tidy)
				_ = screen.Close()
			}
		}
	}
	remove(socket)
	if !all {
		return 1
	}
	return 0
}

// remove takes socket away, and the file it leads to: Codex makes a socket in a folder of its
// own and a link to it, and leaves both when it is killed. ⚠ ONLY THAT FILE: every Codex of the
// account has its sockets in that folder.
func remove(socket string) {
	if to, err := os.Readlink(socket); err == nil {
		if !filepath.IsAbs(to) {
			to = filepath.Join(filepath.Dir(socket), to)
		}
		if info, err := os.Lstat(to); err == nil && info.Mode().Type() == os.ModeSocket {
			_ = os.Remove(to)
		}
	}
	_ = os.Remove(socket)
}

// sweep ends what runs left that ended without doing so, and takes their sockets away: those of
// a process that is gone. A server is among it when run and serve were both killed, as nobody
// was left to end it.
//
// ⚠ NOT TOLD APART: a chat in a container that shares /tmp but has process ids of its own looks
// gone from outside, and what it runs may be ended.
func sweep() {
	files, _ := os.ReadDir(Dir())
	for _, file := range files {
		owner, _, _ := strings.Cut(file.Name(), "-")
		pid, err := strconv.Atoi(owner)
		if err != nil || pid <= 1 || !strings.HasSuffix(file.Name(), ".sock") || !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			continue
		}
		path := filepath.Join(Dir(), file.Name())
		end(path)
		if !answers(path) {
			remove(path)
		}
	}
}

func answers(socket string) bool {
	conn, err := net.DialTimeout("unix", socket, time.Second)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// ownDir makes Dir when it is not there.
func ownDir() error {
	if err := os.Mkdir(Dir(), 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return Private(Dir())
}

// Private is nil when dir is a folder of this account that nobody else may enter. In a folder
// that everybody writes in, another account can have made it first.
func Private(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	owner, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || info.Mode().Perm()&0o077 != 0 || int(owner.Uid) != os.Getuid() {
		return fmt.Errorf("%s is not this account's alone", dir)
	}
	return nil
}
