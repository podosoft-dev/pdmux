package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/usage"
)

const usageHelp = `Usage: pdmux-agent usage statusline

Claude Code's status line command, put there by "hooks install --provider claude".
It records the plan limits in the input Claude Code gives the status line, then
runs the status line command you had before with the same input and prints only
what that command prints.
`

// statuslineStoreName holds the status line a person had before install wrapped it:
// the settings object exactly as it was, or `null` when there was none. It sits next
// to settings.json, in Claude Code's configuration directory.
const statuslineStoreName = "pdmux-statusline.json"

// statuslineEnvMarker is set for the command the wrapper runs. A wrapper that finds
// it is being run by itself — an original that calls it back — runs nothing more,
// instead of starting itself until the machine runs out of processes.
const statuslineEnvMarker = "PDMUX_STATUSLINE_WRAPPED"

// statuslineStoreMax bounds the read of the stored original; one is a few hundred bytes.
const statuslineStoreMax = 64 << 10

// statuslineRecordWait is how long the wrapper waits, after the original has
// finished, for the snapshot to be written. The status line is on screen by then;
// a slow disk costs the next payload's numbers, never the person's status line.
const statuslineRecordWait = time.Second

func commandUsage(argv []string, deps Deps) int {
	if len(argv) == 1 && argv[0] == "statusline" {
		return commandStatusline(deps)
	}
	fmt.Fprint(deps.Stderr, usageHelp)
	return exitRefused
}

// commandStatusline is `pdmux-agent usage statusline`.
//
// ⚠ FAIL-OPEN, AND IT PRINTS ONLY WHAT THE ORIGINAL PRINTS. Claude Code shows this
// command's stdout as the person's status line, so recording the numbers must never
// change it: a payload that is not JSON, a directory that is not writable or a panic
// in the recorder still runs the original with the same input, and its stdout and
// exit code come back unchanged. It opens no connection and starts nothing but the
// original command.
func commandStatusline(deps Deps) int {
	stdin := deps.Stdin
	if stdin == nil {
		stdin = os.Stdin
	}
	// All of it: the original reads the same bytes Claude Code wrote.
	payload, _ := io.ReadAll(stdin)
	getenv := os.Getenv
	if deps.Env != nil {
		getenv = func(name string) string { return deps.Env[name] }
	}
	dir := usage.ClaudeConfigDir(deps.Home, getenv)

	recorded := make(chan struct{})
	go func() {
		defer close(recorded)
		defer func() { _ = recover() }()
		_ = usage.WriteStatuslineSnapshot(dir, payload, time.Now().Unix())
	}()
	code := runOriginalStatusline(dir, payload, deps, getenv)
	select {
	case <-recorded:
	case <-time.After(statuslineRecordWait):
	}
	return code
}

// runOriginalStatusline runs the status line command install replaced, the way
// Claude Code runs one (`/bin/sh -c`, checked on 2.1.341), and returns its exit code.
// No original prints nothing and exits 0.
func runOriginalStatusline(dir string, payload []byte, deps Deps, getenv func(string) string) (code int) {
	defer func() {
		if recover() != nil {
			code = exitOK
		}
	}()
	if getenv(statuslineEnvMarker) != "" {
		return exitOK
	}
	command := originalStatusline(filepath.Join(dir, statuslineStoreName))
	if command == "" {
		return exitOK
	}
	child := exec.Command("/bin/sh", "-c", command)
	child.Stdin = bytes.NewReader(payload)
	child.Stdout = deps.Stdout
	child.Stderr = deps.Stderr
	child.Env = append(os.Environ(), statuslineEnvMarker+"=1")
	if err := child.Start(); err != nil {
		return exitFailed
	}
	// Claude Code cancels a status line that a newer update overtook; the original is
	// cancelled with it rather than left to finish for nobody.
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	defer signal.Stop(signals)
	done := make(chan error, 1)
	go func() { done <- child.Wait() }()
	for {
		select {
		case received := <-signals:
			_ = child.Process.Signal(received)
		case err := <-done:
			return exitStatusOf(err)
		}
	}
}

// exitStatusOf is a finished command's exit code, as a shell reports it.
func exitStatusOf(err error) int {
	if err == nil {
		return exitOK
	}
	var exited *exec.ExitError
	if !errors.As(err, &exited) {
		return exitFailed
	}
	if status, ok := exited.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return 128 + int(status.Signal())
	}
	return exited.ExitCode()
}

// originalStatusline is the command of the status line kept at path, or "" when
// there is none, it is not a command, or it is this wrapper.
func originalStatusline(path string) string {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > statuslineStoreMax {
		return ""
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var original struct {
		Type    *string `json:"type"`
		Command string  `json:"command"`
	}
	if json.Unmarshal(data, &original) != nil {
		return ""
	}
	if original.Type != nil && *original.Type != "command" {
		return ""
	}
	if strings.TrimSpace(original.Command) == "" || statuslineOurs(original.Command) {
		return ""
	}
	return original.Command
}

// statuslineCommand is the status line command install writes.
func statuslineCommand(executable string) string {
	return "'" + strings.ReplaceAll(executable, "'", `'\''`) + "' usage statusline"
}

// statuslineOurs is whether a status line command is this wrapper, from any binary path.
func statuslineOurs(command string) bool {
	return strings.Contains(command, "pdmux-agent") && strings.HasSuffix(strings.TrimSpace(command), " usage statusline")
}
