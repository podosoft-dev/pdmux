package term

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// While pdmux views a tmux session the agent decides how its windows are sized:
// it pins them with resize-window (tmux_owner.go), or, on a tmux without that
// (legacy), the attach chain sets `window-size largest` (WithWindowPolicy).
// Either way these helpers record what each window had before and put it back
// after the last pdmux viewer of the session leaves. The record lives on the
// window as a user option, so an agent restart in between still restores the
// user's value instead of pdmux's.
const (
	windowSizeMarker = "@pdmux-window-size"
	// inheritedWindowSize records that the window had no local window-size.
	inheritedWindowSize = "inherit"
	tmuxPolicyTimeoutMs = 2000
)

// windowSizes are the values tmux accepts; anything else in a marker restores
// to inheriting.
var windowSizes = []string{"largest", "smallest", "manual", "latest"}

var windowIDPattern = regexp.MustCompile(`^@[0-9]+$`)

// tmuxRunner runs one tmux command line and returns its standard output.
type tmuxRunner func(args ...string) (string, error)

// hostTmux runs the tmux a session terminal attaches with, in the environment
// its client gets, so both reach the same server.
func hostTmux(args ...string) (string, error) {
	result := sys.Run(context.Background(), sys.ResolveBinary(muxBinary, ""), args,
		sys.Options{TimeoutMs: tmuxPolicyTimeoutMs, Env: spawnEnv()})
	switch {
	case result.Code == 0 && !result.NotFound:
		return result.Stdout, nil
	case result.NotFound || sys.TmuxSaysNone(result):
		return "", fmt.Errorf("tmux %s failed (code %d)", args[0], result.Code)
	}
	return "", fmt.Errorf("tmux %s (code %d): %w", args[0], result.Code, errTmuxSilent)
}

// errTmuxSilent is a tmux that was stopped, or that failed, before it could answer.
var errTmuxSilent = errors.New("tmux did not answer")

// saveWindowSize records the session's current window's own window-size in the
// marker unless an earlier viewer already did. Failure only means there is
// nothing to restore later: the session does not exist yet (the attach chain
// marks a window it creates), or tmux predates window-size (2.9).
func tmuxSessionTarget(session string) string {
	if strings.HasPrefix(session, "$") {
		return session
	}
	return "=" + session
}

func saveWindowSize(run tmuxRunner, session string) {
	target := tmuxSessionTarget(session) + ":"
	out, err := run("show-options", "-gwv", "window-size", ";", "show-options", "-w", "-t", target)
	if err != nil {
		return
	}
	prior := inheritedWindowSize
	// The first line is the global value; the rest are the window's own options.
	for _, line := range strings.Split(out, "\n")[1:] {
		switch name, value, _ := strings.Cut(strings.TrimSpace(line), " "); name {
		case windowSizeMarker:
			return
		case "window-size":
			prior = value
		}
	}
	_, _ = run("set-option", "-w", "-t", target, windowSizeMarker, prior)
}

// restoreWindowSize puts back every marked window of the session and removes
// the marker. Windows are found by marker rather than by the current window
// because the user may have switched windows since the attach.
func restoreWindowSize(run tmuxRunner, session string) {
	out, err := run("list-windows", "-t", tmuxSessionTarget(session), "-F", "#{window_id} #{"+windowSizeMarker+"}")
	if err != nil {
		return
	}
	for _, line := range strings.Split(out, "\n") {
		id, saved, _ := strings.Cut(strings.TrimSpace(line), " ")
		if saved == "" || !windowIDPattern.MatchString(id) {
			continue
		}
		restore := []string{"set-option", "-w", "-u", "-t", id, "window-size"}
		var cols, rows int
		if slices.Contains(windowSizes, saved) {
			restore = []string{"set-option", "-w", "-t", id, "window-size", saved}
		} else if _, err := fmt.Sscanf(saved, "manual:%dx%d", &cols, &rows); err == nil && cols > 0 && rows > 0 {
			// A window the user had pinned gets its own size back; resize-window
			// sets window-size to manual on its own.
			restore = []string{"resize-window", "-t", id, "-x", strconv.Itoa(cols), "-y", strconv.Itoa(rows)}
		}
		_, _ = run(append(restore, ";", "set-option", "-w", "-u", "-t", id, windowSizeMarker)...)
	}
}

// errPinRefused is a session that exists and whose windows tmux would not
// pin: this tmux cannot size sessions by size owner. A session that is gone
// fails before it and is not this.
var errPinRefused = errors.New("tmux refused to pin a window")

// tmuxPin is what pinning a session found.
type tmuxPin struct {
	// marked is whether a window already carried the marker: pdmux was viewing
	// the session when an agent stopped, or had just stopped viewing it.
	marked bool
	// cols and rows are the session's current window as a client sees it, with
	// the status lines included.
	cols, rows int
	// status is how many status lines a client of the session draws.
	status int
}

// pinSession records the window-size of every window of session that is not
// marked yet (a manual window's size with it), then pins every window at the
// size it has. From then on a client attaching, typing, resizing or leaving
// resizes no window: only resize-window does (tmux 2.9 and later). A window
// that is already that size is not resized, so pinning sends no SIGWINCH.
func pinSession(run tmuxRunner, session string) (tmuxPin, error) {
	target := tmuxSessionTarget(session)
	out, err := run("list-windows", "-t", target, "-F", "#{window_id} #{window_width} #{window_height} #{"+windowSizeMarker+"}",
		";", "display-message", "-p", "-t", target, "#{window_width} #{window_height} #{status}")
	if err != nil {
		return tmuxPin{}, err
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	var pin tmuxPin
	var width, height int
	var status string
	if _, err := fmt.Sscanf(lines[len(lines)-1], "%d %d %s", &width, &height, &status); err != nil {
		return tmuxPin{}, fmt.Errorf("tmux display-message: %w", err)
	}
	pin.status = statusLines(status)
	pin.cols, pin.rows = width, height+pin.status
	type window struct {
		id         string
		cols, rows string
	}
	var all, unmarked []window
	for _, line := range lines[:len(lines)-1] {
		fields := strings.Fields(line)
		if len(fields) < 3 || !windowIDPattern.MatchString(fields[0]) {
			continue
		}
		w := window{fields[0], fields[1], fields[2]}
		all = append(all, w)
		if len(fields) > 3 {
			pin.marked = true
		} else {
			unmarked = append(unmarked, w)
		}
	}
	var write []string
	if len(unmarked) > 0 {
		// One call for every window's own value: each answer follows its id.
		var read []string
		for _, w := range unmarked {
			read = append(read, ";", "display-message", "-p", "-t", w.id, "#{window_id}", ";", "show-options", "-wv", "-t", w.id, "window-size")
		}
		out, err := run(read[1:]...)
		if err != nil {
			return tmuxPin{}, err
		}
		own := map[string]string{}
		current := ""
		for _, line := range strings.Split(out, "\n") {
			line = strings.TrimSpace(line)
			if windowIDPattern.MatchString(line) {
				current = line
			} else if current != "" && line != "" {
				own[current] = line
			}
		}
		for _, w := range unmarked {
			prior := inheritedWindowSize
			if value := own[w.id]; slices.Contains(windowSizes, value) {
				prior = value
			}
			if prior == "manual" {
				prior = "manual:" + w.cols + "x" + w.rows
			}
			write = append(write, ";", "set-option", "-w", "-t", w.id, windowSizeMarker, prior)
		}
	}
	for _, w := range all {
		write = append(write, ";", "resize-window", "-t", w.id, "-x", w.cols, "-y", w.rows)
	}
	if len(write) > 0 {
		if _, err := run(write[1:]...); err != nil {
			return tmuxPin{}, fmt.Errorf("%w: %w", errPinRefused, err)
		}
	}
	return pin, nil
}

// resizeWindows sizes every window of session to cols x rows, which is the
// window, not the client: the status lines are not part of it.
func resizeWindows(run tmuxRunner, session string, cols, rows int) error {
	out, err := run("list-windows", "-t", tmuxSessionTarget(session), "-F", "#{window_id}")
	if err != nil {
		return err
	}
	var args []string
	for _, id := range strings.Fields(out) {
		if windowIDPattern.MatchString(id) {
			args = append(args, ";", "resize-window", "-t", id, "-x", strconv.Itoa(cols), "-y", strconv.Itoa(rows))
		}
	}
	if len(args) == 0 {
		return fmt.Errorf("tmux list-windows: no windows")
	}
	_, err = run(args[1:]...)
	return err
}

// statusLines is how many lines the `status` option takes from a client.
func statusLines(value string) int {
	switch value {
	case "off":
		return 0
	case "2", "3", "4", "5":
		return int(value[0] - '0')
	}
	return 1
}
