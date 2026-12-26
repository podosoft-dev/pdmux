package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/local"
)

// `pdmux-agent hook claude|opencode inlet`: a process that stands beside an AI CLI and prints
// each prompt a person sends from pdmux's chat to its session, one line of JSON
// (local.InletPrompt). The CLI's own extension starts it, reads it, and gives the text to the
// CLI as the person's; then it says what became of it with
// `pdmux-agent hook <cli> inlet <prompt id> taken|later|gone|unsure`.
//
// ⚠ THE TEXT GOES OVER THE SOCKET AND STANDARD OUTPUT ONLY: never an argument, a log or a file.
//
// ⚠ IT ENDS WITH THE CLI, BY ITS OWN LOOK, as the waiter for notes does (hook_wait.go): a CLI
// that was killed leaves its children running.

const (
	// hookInletWord is the argument. An older agent takes it for a payload it cannot read and
	// exits 0, and an extension does not start one again that ended with 0.
	hookInletWord = "inlet"
	// hookInletAgain bounds the time between two tries to reach the agent.
	hookInletAgain = 30 * time.Second
	// hookInletAck is how long an answer is tried: the agent may be restarting.
	hookInletAck = 20 * time.Second
)

// hookInletAlive is how often an empty line goes out, to find a reader that is gone, and
// hookInletLook how often it looks whether its CLI still runs. A test shortens them.
var hookInletAlive, hookInletLook = time.Minute, hookWaitLook

// openInlet is local.OpenInlet; a test replaces it.
var openInlet = local.OpenInlet

var errReaderGone = errors.New("nobody reads the prompts")

func commandHookInlet(ctx context.Context, adapter string, said []string, deps Deps) int {
	if adapter != "claude" && adapter != "opencode" || !local.Supported() {
		return exitOK
	}
	getenv := os.Getenv
	if deps.Env != nil {
		getenv = func(name string) string { return deps.Env[name] }
	}
	key, ok := activity.KeyFromEnv(getenv)
	if !ok {
		return exitOK
	}
	path := localSocketPath(deps.Env)
	if len(said) > 0 {
		if len(said) == 2 && deps.LocalAsk != nil {
			sayInlet(ctx, deps.LocalAsk, path, local.Inlet{ID: said[0], Outcome: said[1]})
		}
		return exitOK
	}
	store := &activity.HookStore{Dir: activity.DefaultHookDir()}
	pid, ok := hookCLIProcess(adapter)
	if !ok || hookCLIDetached(pid) || hookCLIInside(store, key, pid) || headless(adapter, hookCLIArgs(pid), getenv) {
		return exitOK
	}
	born, err := hookCLIStarted(pid)
	if err != nil {
		return exitOK // no way to see it end
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	out := &inletOut{out: deps.Stdout}
	go func() {
		for (wallClock{}).Sleep(ctx, hookInletLook) {
			if now, err := hookCLIStarted(pid); err != nil || now != born {
				cancel()
			}
		}
	}()
	go func() {
		for (wallClock{}).Sleep(ctx, hookInletAlive) {
			if out.line(nil) != nil {
				cancel()
			}
		}
	}()
	binary := watchFile(deps.Executable)
	again := time.Second
	for ctx.Err() == nil {
		inletNext(ctx, binary, adapter, out)
		open := openInlet
		if deps.route != nil {
			open = deps.route.openInlet
		}
		response, err := open(ctx, path, local.Inlet{CLI: adapter, PID: pid}, func(prompt local.InletPrompt) error { return out.line(&prompt) })
		if errors.Is(err, errReaderGone) {
			return exitOK
		}
		if response.Code == local.CodeInletReplaced {
			// ⚠ IT COMES BACK. The CLI loaded its extension again, and nobody reads this one any
			// more; or something else took the line, and would keep it.
			if out.line(nil) != nil {
				return exitOK
			}
			again = hookInletAgain
		}
		if err == nil && response.Code == local.CodeOK {
			again = time.Second // it was open: the agent restarts
		}
		if !hookWaitClock.Sleep(ctx, again) {
			break
		}
		again = min(again*2, hookInletAgain)
	}
	return exitOK
}

// inletNext goes on as the binary that replaced this one, if one did; it returns when none did or
// it cannot be started.
//
// ⚠ ONLY WHILE NO LINE TO THE AGENT IS OPEN. An agent replaces its binary first and restarts
// then, so this is before the first line to the new one. Every prompt that was read has been
// passed on by now, and none can come; what became of the last one is told by a process that the
// CLI starts for it. An open line is never cut for this: the agent would take the helper for gone.
//
// The CLI keeps the process and its pipes. The arguments are those the CLI itself starts one
// with, so an older binary, after an update that was taken back, knows them too.
func inletNext(ctx context.Context, binary *watchedFile, adapter string, out *inletOut) {
	for binary.changed() {
		if binary.replaced() {
			out.mu.Lock() // no empty line half out
			defer out.mu.Unlock()
			_ = hookWaitExec(binary.path, []string{binary.path, "hook", adapter, hookInletWord}, os.Environ())
			return
		}
		if !hookWaitClock.Sleep(ctx, hookWaitLook) {
			return
		}
	}
}

// inletOut writes whole lines to the CLI's extension.
type inletOut struct {
	mu  sync.Mutex
	out io.Writer
}

func (o *inletOut) line(prompt *local.InletPrompt) error {
	line := "\n"
	if prompt != nil {
		raw, err := json.Marshal(prompt)
		if err != nil {
			return err
		}
		line = asciiJSON(string(raw)) + "\n"
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if _, err := io.WriteString(o.out, line); err != nil {
		return errReaderGone
	}
	return nil
}

// asciiJSON escapes what is not ASCII in a JSON text: a pipe cuts it anywhere, also inside a
// character, and its reader may take each piece for whole characters.
func asciiJSON(text string) string {
	var out strings.Builder
	for _, r := range text {
		switch {
		case r < 0x80:
			out.WriteRune(r)
		case r < 0x10000:
			fmt.Fprintf(&out, `\u%04x`, r)
		default:
			high, low := utf16.EncodeRune(r)
			fmt.Fprintf(&out, `\u%04x\u%04x`, high, low)
		}
	}
	return out.String()
}

// sayInlet tells the agent what became of a prompt, again while the agent cannot be reached or
// does not know yet where this process runs.
func sayInlet(ctx context.Context, ask LocalAsk, path string, said local.Inlet) {
	until := hookWaitClock.Now().Add(hookInletAck)
	for hookWaitClock.Now().Before(until) {
		response, err := ask(ctx, path, local.Request{Op: local.OpInletAck, Inlet: &said})
		if err == nil && (response.Code == local.CodeOK || response.Code == local.CodeRequestInvalid) {
			return
		}
		if !hookWaitClock.Sleep(ctx, time.Second) {
			return
		}
	}
}
