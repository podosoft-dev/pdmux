package term

import (
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/UserExistsError/conpty"
	"golang.org/x/sys/windows"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// Spawn uses the operating system's pseudoconsole; no WSL or tmux is required.
func Spawn(spec Spec) (Process, error) {
	return spawnWithPriority(spec, lowerTerminalPriority)
}

// ConPTY still holds the process handle, so the pid cannot be recycled.
// Respect an existing policy and never change the engine's priority.
func lowerTerminalPriority(pid int) error {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_SET_INFORMATION, false, uint32(pid))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	class, err := windows.GetPriorityClass(h)
	if err != nil || class != windows.NORMAL_PRIORITY_CLASS {
		return err
	}
	return windows.SetPriorityClass(h, windows.BELOW_NORMAL_PRIORITY_CLASS)
}

func spawnWithPriority(spec Spec, lower func(int) error) (Process, error) {
	file, err := exec.LookPath(spec.File)
	if err != nil {
		return nil, err
	}
	argv := append([]string{file}, spec.Args...)
	for i := range argv {
		argv[i] = syscall.EscapeArg(argv[i])
	}
	directory := spec.Dir
	if directory == "" {
		directory = HomeDir()
	}
	environment := spec.Env
	if environment == nil {
		environment = spawnEnv()
	}
	environment = withExtraEnv(environment, spec.ExtraEnv)
	cols, rows := clampWindow(spec.Cols, spec.Rows)
	console, err := conpty.Start(strings.Join(argv, " "), conpty.ConPtyDimensions(int(cols), int(rows)), conpty.ConPtyWorkDir(directory), conpty.ConPtyEnv(environment))
	if err != nil {
		return nil, err
	}
	// A handle of our own: console.Close also closes the library's, and its Wait then
	// returns while the program still runs. Opened before anything can close the
	// console, so the number still belongs to this program.
	program, err := os.FindProcess(console.Pid())
	if err != nil {
		// In the background and with a reader: before Windows 11 24H2 the close can
		// wait for its output to be read, and the caller holds the engine's lock.
		go func() { _, _ = io.Copy(io.Discard, console) }()
		go func() { _ = console.Close() }()
		return nil, err
	}
	_ = lower(console.Pid())
	p := &windowsProcess{console: console, program: program, output: make(chan []byte, outputQueueDepth), exit: make(chan *int, 1), ended: make(chan struct{})}
	// The reader has a channel of its own, so the relay can end the output without it.
	raw, relayed := make(chan []byte), make(chan struct{})
	go pumpOutput(console, raw, make(chan struct{}))
	go func() {
		defer close(relayed)
		outputRelay{quiet: endQuiet, limit: endLimit, consoleClosed: p.ConsoleClosed, logger: log.New(log.Options{})}.
			run(raw, p.output, p.ended)
	}()
	go func() {
		state, waitErr := program.Wait()
		close(p.ended)
		// ClosePseudoConsole may wait for its output pipe to drain on Windows 10.
		// Keep the independent reader running throughout shutdown. The close is not
		// waited for: it and the read it ends have no limit of their own, and the
		// relay gives them one.
		go p.closeConsole()
		<-relayed
		var status *int
		if waitErr == nil && !p.killed.Load() {
			value := state.ExitCode()
			status = &value
		}
		p.exit <- status
		close(p.exit)
	}()
	return p, nil
}

type windowsProcess struct {
	console *conpty.ConPty
	program *os.Process
	output  chan []byte
	exit    chan *int
	// ended closes when the program has ended, whoever still reads its output.
	ended  chan struct{}
	close  sync.Once
	killed atomic.Bool
	// closing is set before the console's handles are closed. A program can outlive
	// them by killGrace, and a closed handle's value may name something else by then.
	closing atomic.Bool
	// resizing keeps the console open under a resize that has started.
	resizing sync.Mutex
	// consoleClosed is set once closing the console has returned.
	consoleClosed atomic.Bool
}

func (p *windowsProcess) Pid() *int             { pid := p.console.Pid(); return &pid }
func (p *windowsProcess) Output() <-chan []byte { return p.output }
func (p *windowsProcess) Exit() <-chan *int     { return p.exit }

// Ended says that the program has ended, which Exit tells only after its last output.
func (p *windowsProcess) Ended() bool {
	select {
	case <-p.ended:
		return true
	default:
		return false
	}
}
func (p *windowsProcess) Write(data string) error {
	if p.closing.Load() {
		return os.ErrClosed
	}
	_, err := p.console.Write([]byte(data))
	return err
}
func (p *windowsProcess) Resize(cols, rows int) error {
	p.resizing.Lock()
	defer p.resizing.Unlock()
	if p.closing.Load() {
		return os.ErrClosed
	}
	c, r := clampWindow(cols, rows)
	return p.console.Resize(int(c), int(r))
}

// Kill closes the console, and ends the program itself if that did not.
//
// All console clients receive CTRL_CLOSE_EVENT, but a shell that is still starting
// can miss it and run on with nobody able to reach it. Only this pseudoconsole is
// closed and only this program is ended, through the handle opened when it started:
// no PID lookup can reach another program after the number is reused. For programs
// the shell started the agent does nothing beyond closing their console.
func (p *windowsProcess) Kill() {
	if p.killed.Swap(true) {
		return
	}
	p.closing.Store(true)
	// The close below is this terminal's hang-up. FinishKills holds an exiting process for the rest.
	track(&ending{ended: p.ended})
	// Not after the close, which may itself wait for the program on Windows 10.
	// Once the program has ended this does nothing: its Wait released the handle.
	time.AfterFunc(killGrace, func() { _ = p.program.Kill() })
	go p.closeConsole()
}

func (p *windowsProcess) closeConsole() {
	p.close.Do(func() {
		p.resizing.Lock()
		p.closing.Store(true)
		p.resizing.Unlock()
		_ = p.console.Close()
		p.consoleClosed.Store(true)
	})
}

// ConsoleClosed says that closing the console has returned.
func (p *windowsProcess) ConsoleClosed() bool { return p.consoleClosed.Load() }

func HomeDir() string { home, _ := os.UserHomeDir(); return home }

// spawnEnv is the agent's environment without its control variables (sys.AgentEnv).
func spawnEnv() []string { return sys.ChildEnv() }
