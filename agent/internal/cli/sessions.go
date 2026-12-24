package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
	"github.com/podosoft-dev/pdmux/agent/internal/term"
	xterm "golang.org/x/term"
)

const sessionHelp = "Usage: pdmux-agent session new|attach|list|terminate|history [name] [--config path] [--root path] [--json]\n       pdmux-agent session state|send|start <name> (see `pdmux-agent session state --help`)\n       pdmux-agent session root [--config path]   print the engine root this config uses\nDetach: Ctrl+] d. History: Ctrl+] [ / ]. Pan: Ctrl+] arrows. Follow: Ctrl+] f. Literal prefix: Ctrl+] Ctrl+].\n"

func commandSessions(ctx context.Context, argv []string, deps Deps) int {
	if len(argv) > 0 && (argv[0] == "state" || argv[0] == "send" || argv[0] == "start") {
		return commandDispatch(ctx, argv[0], argv[1:], deps)
	}
	action, name, root, configuration := "list", "", "", ""
	jsonOutput := false
	if len(argv) > 0 {
		action = argv[0]
		argv = argv[1:]
	}
	for i := 0; i < len(argv); i++ {
		switch argv[i] {
		case "--json":
			jsonOutput = true
		case "--config", "--root":
			flag := argv[i]
			i++
			if i >= len(argv) {
				fmt.Fprint(deps.Stderr, sessionHelp)
				return exitRefused
			}
			if flag == "--root" {
				root = argv[i]
			} else {
				configuration = argv[i]
			}
		default:
			if name != "" || strings.HasPrefix(argv[i], "-") {
				fmt.Fprint(deps.Stderr, sessionHelp)
				return exitRefused
			}
			name = argv[i]
		}
	}
	resolved := resolve(Args{Config: configuration}, deps)
	// The engine is chosen by the config file, so another file is another agent's
	// sessions. `serve` is given its --root and reads nothing from the file.
	if resolved.NamedError != "" && action != "serve" {
		fmt.Fprintln(deps.Stderr, resolved.NamedError)
		return exitRefused
	}
	client := session.LocalClient(resolved.ConfigPath, resolved.SessionRoot, deps.Executable, AgentVersion)
	if root != "" {
		client.Root = root
	}
	if action == "root" {
		// For the desktop: the root its link's config must name, so it never
		// re-implements the per-config hash (session.RootFor).
		if name != "" {
			fmt.Fprint(deps.Stderr, sessionHelp)
			return exitRefused
		}
		fmt.Fprintln(deps.Stdout, client.Root)
		return exitOK
	}
	if action == "serve" {
		if root == "" {
			return exitRefused
		}
		err := session.ServeWithSpawn(ctx, root, AgentVersion, nativeShell)
		// A shell this engine is still ending would outlive it, with nobody able to reach it.
		term.FinishKills()
		if err != nil {
			fmt.Fprintln(deps.Stderr, err)
			return exitFailed
		}
		return exitOK
	}
	if action == "new" || action == "attach" {
		return attachSession(ctx, client, action, name, deps)
	}
	if action == "stop" {
		_, err := client.Request(ctx, session.Request{Action: "shutdown"})
		if err != nil {
			fmt.Fprintln(deps.Stderr, err)
			return exitFailed
		}
		return exitOK
	}
	if action != "list" && action != "terminate" && action != "history" {
		fmt.Fprint(deps.Stderr, sessionHelp)
		return exitRefused
	}
	if action == "list" {
		reply, err := client.Request(ctx, session.Request{Action: "list"})
		if err != nil && err.Error() != "SESSION_ENGINE_NOT_RUNNING" {
			fmt.Fprintln(deps.Stderr, err)
			return exitFailed
		}
		if reply.Sessions == nil {
			reply.Sessions = []session.Info{}
		}
		if jsonOutput {
			_ = json.NewEncoder(deps.Stdout).Encode(reply.Sessions)
		} else {
			for _, item := range reply.Sessions {
				fmt.Fprintf(deps.Stdout, "%s\t%s\t%d attached\n", item.Name, item.ID, item.Attached)
			}
		}
		return exitOK
	}
	info, err := client.Find(ctx, name)
	if err != nil {
		fmt.Fprintln(deps.Stderr, err)
		return exitFailed
	}
	reply, err := client.Request(ctx, session.Request{Action: action, ID: info.ID})
	if err != nil {
		fmt.Fprintln(deps.Stderr, err)
		return exitFailed
	}
	if jsonOutput {
		_ = json.NewEncoder(deps.Stdout).Encode(reply)
	} else if action == "history" {
		for _, line := range reply.Lines {
			fmt.Fprintln(deps.Stdout, line)
		}
	}
	return exitOK
}

func attachSession(ctx context.Context, client *session.Client, action, name string, deps Deps) int {
	if name == "" {
		fmt.Fprint(deps.Stderr, sessionHelp)
		return exitRefused
	}
	fd := int(os.Stdin.Fd())
	outputFD := int(os.Stdout.Fd())
	if !xterm.IsTerminal(fd) || !xterm.IsTerminal(outputFD) {
		fmt.Fprintln(deps.Stderr, "A terminal is required for interactive attachment")
		return exitRefused
	}
	// Windows reads console dimensions from the screen buffer (stdout), while
	// raw input mode belongs to stdin. Unix PTYs accept either descriptor.
	cols, rows, err := xterm.GetSize(outputFD)
	if err != nil {
		fmt.Fprintln(deps.Stderr, "Could not read terminal size:", err)
		return exitFailed
	}
	request := session.Request{Action: "attach", Name: name, Cols: cols, Rows: rows}
	if action == "new" {
		request.Action = "create"
		request.Directory, _ = os.Getwd()
	}
	attachment, err := client.Attach(ctx, request)
	if err != nil {
		fmt.Fprintln(deps.Stderr, err)
		return exitFailed
	}
	defer attachment.Close()
	previous, err := xterm.MakeRaw(fd)
	if err != nil {
		return exitFailed
	}
	defer xterm.Restore(fd, previous)
	restoreOutput, err := enableOutputVT(outputFD)
	if err != nil {
		fmt.Fprintln(deps.Stderr, "Could not enable terminal rendering:", err)
		return exitFailed
	}
	defer restoreOutput()
	defer fmt.Fprint(deps.Stdout, "\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1049l")
	input := make(chan []byte, 1)
	go func() {
		buffer := make([]byte, 4096)
		for {
			n, err := os.Stdin.Read(buffer)
			if n > 0 {
				data := append([]byte(nil), buffer[:n]...)
				select {
				case input <- data:
				case <-ctx.Done():
					return
				}
			}
			if err != nil {
				close(input)
				return
			}
		}
	}()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	prefix := false
	historyNavigation := false
	control := ""
	x, y := 0, 0
	flush := func() {
		var requests []session.Request
		requests, control = typedRequests(control, attachment.Mouse)
		for _, request := range requests {
			_ = attachment.Send(request)
		}
	}
	for {
		select {
		case <-ctx.Done():
			return exitOK
		case <-ticker.C:
			c, r, err := xterm.GetSize(outputFD)
			if err == nil && (c != cols || r != rows) {
				cols, rows = c, r
				_ = attachment.Send(session.Request{Action: "resize", Cols: c, Rows: r})
			}
		case reply, ok := <-attachment.Replies():
			if !ok {
				return exitFailed
			}
			if reply.Screen != nil {
				x, y = reply.Screen.X, reply.Screen.Y
				if reply.Screen.Follow {
					historyNavigation = false
				}
				if _, err := io.WriteString(deps.Stdout, reply.Screen.Data); err != nil {
					return exitFailed
				}
			}
			if reply.Type == "exit" {
				if reply.Code != nil {
					return *reply.Code
				}
				return exitOK
			}
			if reply.Error != "" {
				return exitFailed
			}
		case data, ok := <-input:
			if !ok {
				return exitOK
			}
			for _, value := range data {
				if prefix {
					if control != "" || value == 27 {
						control += string([]byte{value})
						if len(control) < 3 {
							continue
						}
						switch control {
						case "\x1b[A":
							y--
						case "\x1b[B":
							y++
						case "\x1b[C":
							x++
						case "\x1b[D":
							x--
						}
						if historyNavigation && (control == "\x1b[A" || control == "\x1b[B") {
							delta := 1
							if control == "\x1b[B" {
								delta = -1
							}
							_ = attachment.Send(session.Request{Action: "history", Y: delta})
						} else {
							_ = attachment.Send(session.Request{Action: "viewport", X: max(0, x), Y: max(0, y)})
						}
						prefix = false
						control = ""
						continue
					}
					prefix = false
					switch value {
					case 'd':
						return exitOK
					case '[':
						historyNavigation = true
						_ = attachment.Send(session.Request{Action: "history", Y: max(1, rows-1)})
						continue
					case ']':
						_ = attachment.Send(session.Request{Action: "history", Y: -max(1, rows-1)})
						continue
					case 'f':
						historyNavigation = false
						_ = attachment.Send(session.Request{Action: "viewport", Follow: true})
						continue
					case 29:
						_ = attachment.Send(session.Request{Action: "input", Data: string([]byte{29})})
						continue
					default:
						continue
					}
				}
				if value == 29 {
					flush()
					prefix = true
					continue
				}
				// Send UTF-8 bytes together below; a string containing one byte of a
				// multibyte character would be replaced by JSON encoding.
				control += string([]byte{value})
			}
			if !prefix && control != "" {
				flush()
			}
		}
	}
}

// mouseReport starts a mouse report in the older encoding; its button, column and row
// follow, one byte each.
const mouseReport = "\x1b[M"

// typedRequests is what the session engine is asked for the bytes read from the
// terminal, and the bytes that wait for the rest of a character or a report.
//
// ⚠ AN INPUT FRAME CARRIES TEXT. From column 96 on, a report in the older encoding has
// a byte that is no text, and JSON would put U+FFFD in its place: it goes as a `mouse`
// action, and not at all to an engine that has none (mouse is false).
func typedRequests(data string, mouse bool) (requests []session.Request, rest string) {
	input := func(text string) {
		if text != "" {
			requests = append(requests, session.Request{Action: "input", Data: text})
		}
	}
	start := 0
	for from := 0; ; {
		at := strings.Index(data[from:], mouseReport)
		if at < 0 {
			break
		}
		at += from
		end := at + len(mouseReport) + 3
		if end > len(data) {
			input(data[start:at])
			return requests, data[at:]
		}
		from = end
		values := data[end-3 : end]
		if values[0] < utf8.RuneSelf && values[1] < utf8.RuneSelf && values[2] < utf8.RuneSelf {
			continue
		}
		input(data[start:at])
		start = end
		button, x, y := int(values[0])-32, int(values[1])-32, int(values[2])-32
		if mouse && session.ValidMouse(button, x, y) {
			requests = append(requests, session.Request{Action: "mouse", Button: button, X: x, Y: y})
		}
	}
	end := len(data)
	for end > start && !utf8.ValidString(data[start:end]) && end > len(data)-utf8.UTFMax {
		end--
	}
	if end > start {
		input(data[start:end])
	}
	return requests, data[end:]
}

// nativeShell starts a native session's shell. The session's UUID reaches the
// shell as PDMUX_SESSION_ID, so an AI CLI's hook run inside it can say which
// session it reports for.
func nativeShell(r session.SpawnRequest) (session.Process, error) {
	// The same shell whichever agent started this engine (term.SessionEnv), and
	// the program is picked from that environment rather than the engine's own.
	environment := term.SessionEnv(os.Environ(), loginShell)
	resolved, err := term.ResolveTarget(protocol.TerminalTarget{Kind: protocol.TerminalShell}, lookupIn(environment))
	if err != nil {
		return nil, err
	}
	extra := []string{sys.EnvSessionID + "=" + r.ID}
	for name, value := range r.Environment {
		extra = append(extra, name+"="+value)
	}
	return term.Spawn(term.Spec{
		File: resolved.File, Args: resolved.Args, Cols: r.Cols, Rows: r.Rows, Dir: r.Directory,
		Env:      environment,
		ExtraEnv: extra,
	})
}

// lookupIn reads one variable from an environment list (the last entry wins,
// as it does for exec).
func lookupIn(environment []string) func(string) string {
	return func(name string) string {
		value := ""
		for _, entry := range environment {
			if key, rest, ok := strings.Cut(entry, "="); ok && (key == name || runtime.GOOS == "windows" && strings.EqualFold(key, name)) {
				value = rest
			}
		}
		return value
	}
}
