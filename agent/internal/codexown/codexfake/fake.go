//go:build !windows

// Package codexfake is a stand-in for Codex 0.180.0 as far as internal/codexown and the agent use
// it, for tests: a test binary that was started under the name codex runs Main.
//
// It does what was measured with the real one: its socket is a link to a file in a folder that
// all of them share, both stay when it is killed, it speaks WebSocket, a queued text is taken at
// once, a Codex that lost its server tries for ever, and the command it leaves on the screen
// names the server's address.
package codexfake

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/sys/unix"
	"golang.org/x/term"
)

// Thread is the conversation it has on the screen.
const Thread = "01a2b054-9de3-7480-8d4f-aebb8ca724be"

// Started is one start of the fake, a line of the file "starts" in its CODEX_HOME.
type Started struct {
	Args      []string
	PID, PGID int
	Pane, Dir string
}

// Work is one process of the command that a server runs, a line of the file "work": the
// "command", a "part" of it in its process group, a "daemon" in a session of its own, and an
// "orphan", which is in the group and whose parent has ended. A "helper" is no command's: it is in
// the group of the server.
type Work struct {
	Kind string
	PID  int
}

// Queued is one text it was given, a line of the file "taken".
type Queued struct{ Thread, ID, Text string }

func home(name string) string { return filepath.Join(os.Getenv("CODEX_HOME"), name) }

func note(name string, line any) {
	data, _ := json.Marshal(line)
	file, err := os.OpenFile(home(name), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer file.Close()
	_, _ = file.Write(append(data, '\n'))
}

// Main is the program. The file "mode" of its CODEX_HOME says what is wrong with it:
//
//	old       it is 0.179.0
//	refuses   its server does not start
//	deaf      its server never listens
//	stubborn  its server does not end when it is asked to
//	patient   its server ends when it is asked a second time, as one with a turn under way does
//	polite    Codex ends by itself when it is asked to, and leaves the terminal as it is
//	breaks    the connection breaks once a text was taken
//	holds     its queue is not taken from
//	lost      it queues a text and does not say so
//	works     its server runs a command, and leaves it running when it ends (measured in a turn)
//	defiant   that command does not listen to SIGTERM
//	daemon    that command starts a daemon
//	orphan    that command is "(orphan &); command", and ends with the server
//	astray    that command is in the process group of the shell that Codex was typed in
//	helps     its server runs a helper, and leaves it running when it ends
func Main(args []string) int {
	mode, _ := os.ReadFile(home("mode"))
	is := func(what string) bool { return slices.Contains(strings.Fields(string(mode)), what) }
	if slices.Contains(args, "--version") {
		if is("old") {
			fmt.Println("codex-cli 0.179.0")
		} else {
			fmt.Println("codex-cli 0.180.0")
		}
		return 0
	}
	if len(args) == 2 && args[0] == "work" {
		return work(args[1], is)
	}
	dir, _ := os.Getwd()
	note("starts", Started{Args: args, PID: os.Getpid(), PGID: syscall.Getpgrp(), Pane: os.Getenv("TMUX_PANE"), Dir: dir})
	at := func(flag string) string {
		if i := slices.Index(args, flag); i >= 0 && i+1 < len(args) {
			return strings.TrimPrefix(args[i+1], "unix://")
		}
		return ""
	}
	switch {
	case slices.Contains(args, "app-server"):
		if is("refuses") {
			return 1
		}
		return serve(at("--listen"), is)
	case at("--remote") != "":
		return show(at("--remote"), is)
	}
	fmt.Println("alone")
	return 0
}

// work is a process of the command that a server runs.
func work(kind string, is func(string) bool) int {
	if is("defiant") {
		signal.Ignore(syscall.SIGTERM)
	}
	switch {
	case kind == "between":
		start("orphan", nil)
		return 0
	case kind == "orphan":
		for {
			if group, _ := syscall.Getpgid(os.Getppid()); group != syscall.Getpgrp() {
				break
			}
			time.Sleep(time.Millisecond)
		}
	case kind == "command" && is("orphan"):
		start("between", nil)
	case kind == "command":
		start("part", nil)
		if is("daemon") {
			start("daemon", &syscall.SysProcAttr{Setsid: true})
		}
	}
	note("work", Work{Kind: kind, PID: os.Getpid()})
	time.Sleep(time.Minute)
	return 0
}

func start(kind string, how *syscall.SysProcAttr) *exec.Cmd {
	command := exec.Command(os.Args[0], "work", kind)
	command.SysProcAttr = how
	if command.Start() == nil {
		go func() { _ = command.Wait() }()
	}
	return command
}

func serve(link string, is func(string) bool) int {
	stop := make(chan os.Signal, 4)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGHUP)
	for is("deaf") {
		<-stop
		return 0
	}
	shared := home("daemon")
	_ = os.Mkdir(shared, 0o700)
	file := filepath.Join(shared, fmt.Sprint(os.Getpid()))
	listener, err := net.Listen("unix", file)
	if err != nil || os.Symlink(file, link) != nil {
		return 1
	}
	if is("helps") {
		start("helper", nil)
	}
	var command *exec.Cmd
	if is("works") {
		how := &syscall.SysProcAttr{Setsid: true}
		if is("astray") {
			// The shell leads the session.
			shell, _ := unix.Getsid(0)
			how = &syscall.SysProcAttr{Setpgid: true, Pgid: shell}
		}
		command = start("command", how)
	}
	s := &server{is: is}
	go func() { _ = http.Serve(listener, s) }()
	for asked := 1; ; asked++ {
		by := <-stop
		// In a turn it waits for that, until it is asked again; a hangup does not hurry it.
		turn := is("patient") || is("works")
		if !is("stubborn") && (!turn || asked > 1 && by == syscall.SIGTERM) {
			note("ended", asked)
			if is("orphan") {
				// As Linux does to the first process of a command.
				_ = command.Process.Kill()
			}
			break
		}
	}
	_ = os.Remove(link)
	_ = os.Remove(file)
	return 0
}

type server struct {
	is    func(string) bool
	mu    sync.Mutex
	queue []Queued
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer func() { _ = conn.CloseNow() }()
	say := func(message map[string]any) {
		data, _ := json.Marshal(message)
		_ = conn.Write(r.Context(), websocket.MessageText, data)
	}
	greeted := false
	for {
		_, data, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var asked struct {
			ID     *int
			Method string
			Params struct {
				ThreadID           string `json:"threadId"`
				ClientID           string `json:"clientUserMessageId"`
				QueuedSubmissionID string `json:"queuedSubmissionId"`
				Input              []struct{ Text string }
			}
		}
		if json.Unmarshal(data, &asked) != nil || asked.ID == nil {
			continue
		}
		note("asked", asked.Method)
		// A request of its own, whose number is no answer's.
		say(map[string]any{"id": *asked.ID, "method": "item/tool/requestUserInput", "params": map[string]any{}})
		result := map[string]any{}
		p := asked.Params
		s.mu.Lock()
		switch {
		case asked.Method == "initialize":
			greeted = true
		case !greeted:
			result = nil
		case asked.Method == "config/read":
			config, _ := os.ReadFile(home("trust.json"))
			if json.Unmarshal(config, &result) != nil {
				result = map[string]any{"config": map[string]any{}, "layers": []any{}}
			}
		case asked.Method == "thread/queue/add":
			text := Queued{Thread: p.ThreadID, ID: p.ClientID, Text: p.Input[0].Text}
			if s.is("holds") || s.is("lost") {
				s.queue = append(s.queue, text)
			} else {
				note("taken", text)
			}
			if s.is("breaks") {
				s.mu.Unlock()
				return
			}
			if s.is("lost") {
				s.mu.Unlock()
				continue
			}
			result["queuedSubmission"] = map[string]any{"id": "q-" + p.ClientID, "clientUserMessageId": p.ClientID}
		case asked.Method == "thread/queue/list":
			rows := []any{}
			for _, text := range s.queue {
				rows = append(rows, map[string]any{"id": "q-" + text.ID, "clientUserMessageId": text.ID})
			}
			result["data"], result["nextCursor"] = rows, nil
		case asked.Method == "thread/queue/delete":
			before := len(s.queue)
			s.queue = slices.DeleteFunc(s.queue, func(text Queued) bool { return "q-"+text.ID == p.QueuedSubmissionID })
			result["deleted"] = len(s.queue) < before
		default:
			result = nil
		}
		s.mu.Unlock()
		if result == nil {
			say(map[string]any{"id": *asked.ID, "error": map[string]any{"code": -32600}})
			continue
		}
		say(map[string]any{"id": *asked.ID, "result": result})
	}
}

// show is the Codex a person sees, with its server at socket.
func show(socket string, is func(string) bool) int {
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws://localhost/", &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}})
	if err != nil {
		fmt.Println("no server:", err)
		return 1
	}
	before, err := term.MakeRaw(0)
	if err != nil {
		fmt.Println("no terminal:", err)
		return 1
	}
	if is("polite") {
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, syscall.SIGTERM)
		go func() { <-stop; os.Exit(1) }()
	}
	fmt.Print("\x1b[?1049h\x1b[?25lready\r\n")
	go func() {
		_, _, _ = conn.Read(context.Background())
		fmt.Print("Reconnecting to server…\r\n")
	}()
	line, _ := bufio.NewReader(os.Stdin).ReadString('\r')
	if line != "/quit\r" {
		// The terminal is gone.
		return 1
	}
	fmt.Print("\x1b[?1049l\x1b[?25h")
	_ = term.Restore(0, before)
	fmt.Printf("Disconnected. No turn is running.\nTo reconnect, run:\n  codex --remote unix://%s resume %s\n", socket, Thread)
	return 0
}
