package cli

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/agent"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

const dispatchHelp = `Usage:
  pdmux-agent session state <name> [--tmux] [--json]
  pdmux-agent session send  <name> [--tmux] [--no-submit] [--json] < prompt.txt
  pdmux-agent session start <name> --program claude|codex|opencode|gemini
                            [--model m]
                            [--effort e] [--mode default|acceptEdits|bypass]
                            [--cwd dir] [--tmux] [--json]

<name> is a native session's name or id, or with --tmux a tmux session's name.
send reads the prompt from stdin, so it never shows in a process list. It
writes only into an AI CLI waiting for a prompt, and start only into an empty
shell; anything else is refused with a code, and nothing is typed.
`

// dispatchArgs are what `session state|send|start` take.
type dispatchArgs struct {
	name, program, model, effort, mode, cwd, config string
	tmux, noSubmit, json                            bool
}

func parseDispatchArgs(argv []string) (dispatchArgs, bool) {
	parsed := dispatchArgs{mode: "default"}
	values := map[string]*string{
		"--program": &parsed.program, "--model": &parsed.model, "--effort": &parsed.effort,
		"--mode": &parsed.mode, "--cwd": &parsed.cwd, "--config": &parsed.config,
	}
	for i := 0; i < len(argv); i++ {
		switch flag := argv[i]; flag {
		case "--tmux":
			parsed.tmux = true
		case "--no-submit":
			parsed.noSubmit = true
		case "--json":
			parsed.json = true
		default:
			if target, ok := values[flag]; ok {
				i++
				if i >= len(argv) {
					return parsed, false
				}
				*target = argv[i]
				continue
			}
			if parsed.name != "" || strings.HasPrefix(flag, "-") {
				return parsed, false
			}
			parsed.name = flag
		}
	}
	return parsed, parsed.name != ""
}

// commandDispatch runs `session state|send|start` through the same judging and
// guards the server's dispatches take.
func commandDispatch(ctx context.Context, action string, argv []string, deps Deps) int {
	parsed, ok := parseDispatchArgs(argv)
	if !ok || (action == "start" && parsed.program == "") || (action != "start" && parsed.program != "") {
		fmt.Fprint(deps.Stderr, dispatchHelp)
		return exitRefused
	}
	target := ""
	command := protocol.AgentDispatch{
		CommandID:      newCommandID(),
		Action:         map[string]string{"state": "screen", "send": "send", "start": "start"}[action],
		Submit:         !parsed.noSubmit,
		PermissionMode: parsed.mode,
		TimeoutMs:      120_000,
	}
	if action == "send" {
		stdin := deps.Stdin
		if stdin == nil {
			stdin = os.Stdin
		}
		text, err := io.ReadAll(io.LimitReader(stdin, protocol.DispatchTextMax+1))
		if err != nil {
			fmt.Fprintln(deps.Stderr, err)
			return exitFailed
		}
		// The newline a shell's `echo` or a file's last line ends with is not
		// part of the prompt: sent, it would read as a second line.
		command.Text = strings.TrimSuffix(strings.TrimSuffix(string(text), "\n"), "\r")
	}
	command.Program, command.Model = optional(parsed.program), optional(parsed.model)
	command.Effort, command.Cwd = optional(parsed.effort), optional(parsed.cwd)
	resolved := resolve(Args{Config: parsed.config}, deps)
	// Refused before anything is typed: see commandSessions.
	if resolved.NamedError != "" {
		fmt.Fprintln(deps.Stderr, resolved.NamedError)
		return exitRefused
	}
	client := session.LocalClient(resolved.ConfigPath, resolved.SessionRoot, deps.Executable, AgentVersion)
	if parsed.tmux {
		command.Backend = "tmux"
		// By id, as the server sends it: `=name:` is an exact match, never a prefix.
		found := sys.Run(ctx, sys.ResolveBinary("tmux", ""), []string{"display-message", "-p", "-t", "=" + parsed.name + ":", "#{session_id}"}, sys.Options{TimeoutMs: 4000})
		id := strings.TrimSpace(found.Stdout)
		if found.Code != 0 && !found.NotFound && !sys.TmuxSaysNone(found) {
			fmt.Fprintln(deps.Stderr, "DISPATCH_FAILED: tmux did not answer")
			return exitFailed
		}
		if found.Code != 0 || id == "" {
			fmt.Fprintln(deps.Stderr, "SESSION_NOT_FOUND")
			return exitFailed
		}
		command.TmuxID, target = &id, "tmux:"+id
	} else {
		command.Backend = "native"
		info, err := client.Find(ctx, parsed.name)
		if err != nil {
			fmt.Fprintln(deps.Stderr, err)
			return exitFailed
		}
		command.SessionID, target = &info.ID, "native:"+info.ID
	}
	observer := activity.NewObserver(activity.Options{Hooks: &activity.HookStore{Dir: activity.DefaultHookDir()}})
	result := agent.Dispatch(ctx, observer, client, command, tellTyped(ctx, deps.LocalAsk, local.SocketPath(deps.Env), target))
	return printDispatch(result, action, parsed.json, deps)
}

// tellTyped tells the agent that runs on this host of the keys this process presses in session:
// it cannot see them, and pdmux's chat relies on what was typed (agent.Typing). Without an agent
// there is nobody to tell; one that is only busy is asked again, and then no key is pressed.
func tellTyped(ctx context.Context, ask LocalAsk, path, session string) agent.Typing {
	return func(pid int) error {
		if pid != 0 || ask == nil {
			return nil
		}
		for range typedTries {
			response, err := ask(ctx, path, local.Request{Op: local.OpTyped, Session: session})
			if errors.Is(err, local.ErrUnreachable) || err == nil && response.Code != local.CodeBusy && response.Code != local.CodeTimeout {
				return nil
			}
			if !hookWaitClock.Sleep(ctx, 200*time.Millisecond) {
				break
			}
		}
		return errors.New("the agent on this host was too busy to hear of the key, so it was not pressed")
	}
}

const typedTries = 10

func printDispatch(result protocol.DispatchResult, action string, asJSON bool, deps Deps) int {
	code := exitOK
	if result.Code != "ok" {
		code = exitFailed
	}
	if asJSON {
		_ = json.NewEncoder(deps.Stdout).Encode(result)
		return code
	}
	if result.Code != "ok" {
		fmt.Fprintf(deps.Stderr, "%s: %s\n", result.Code, result.Message)
	}
	if judged := result.Activity; judged != nil && (action == "state" || result.Code == "ok") {
		words := []string{judged.State}
		for _, value := range []*string{judged.Profile, judged.Model, judged.Effort, judged.Program} {
			if value != nil && *value != "" {
				words = append(words, *value)
			}
		}
		fmt.Fprintln(deps.Stdout, strings.Join(words, "\t"))
	}
	return code
}

func optional(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func newCommandID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
