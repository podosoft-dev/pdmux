package activity

import (
	"strings"
	"time"
	"unicode"
)

// The rows a started CLI did not draw.
//
// ⚠ A COMMAND LINE DOES NOT CLEAR THE SCREEN ABOVE IT. A CLI that draws inline
// (Claude Code 2.1.346 does) starts below the shell's old output, and that output
// stays on the visible screen until the CLI's own rows scroll it away. A
// profile's rules match any visible row, so an old row read as the new CLI's.
// Measured on a tmux pane: a folder-trust question declined a moment before
// (`enter to confirm · esc to cancel`) left its rows above the new run's empty
// prompt, and the start answered START_WAITING 0.26 s after the CLI came to the
// front; the session then stayed waiting, so every prompt sent to it was
// refused. An earlier run's `❯ /exit` read as idle before the new run drew
// anything, which starts the wait for a steady prompt too early.
//
// A dispatch that types the command line knows the screen it typed into, so it
// tells the observer (Launching); the rows from that screen are blanked before
// the rules read the CLI's screen. A CLI a person starts is still read whole:
// nothing saw the screen it started on.

// launchMark is the screen a dispatch typed a command line into.
type launchMark struct {
	// before is the screen down to the prompt row the command line went on.
	before []string
	line   string
	at     time.Time
	// used is set once a CLI's screen was read with it.
	used bool
}

// commandRowsMax bounds how many rows the typed command line may wrap over.
const commandRowsMax = 32

// staleRows is how many rows at the top of lines were there before the launch:
// the shell's old output, then the rows the command line took. It is 0 once the
// screen no longer shows them in that order: scrolled away, cleared, or redrawn
// at another width.
func staleRows(mark *launchMark, lines []string) int {
	want := squash(mark.line)
	row := len(mark.before) - 1
	if want == "" || row < 0 {
		return 0
	}
	// The CLI's rows push the old ones up; shift is by how many.
	for shift := 0; shift <= row; shift++ {
		prompt := row - shift
		if prompt >= len(lines) || !sameRows(lines[:prompt], mark.before[shift:row]) {
			continue
		}
		// The prompt row now holds the command line, perhaps over several rows.
		typed := ""
		for end := prompt + 1; end <= len(lines) && end-prompt <= commandRowsMax; end++ {
			typed += squash(lines[end-1])
			if strings.Contains(typed, want) {
				return end
			}
		}
	}
	return 0
}

func sameRows(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// squash drops white space: a wrapped row loses its trailing blanks when the
// screen is read as text, so the command line is compared without any.
func squash(text string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, text)
}

// Launching tells the observer that a dispatch is starting a program with line,
// typed at the cursor of before. Until the program's output moves them away,
// the rows of before and of the command line are not read as that program's
// screen. A screen without a cursor marks nothing.
func (o *Observer) Launching(key string, before Screen, line string) {
	if key == "" || before.CursorY < 0 || before.CursorY >= len(before.Lines) {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	rows := append([]string(nil), before.Lines[:before.CursorY+1]...)
	o.launches[key] = &launchMark{before: rows, line: line, at: o.now()}
}

// ownRows is screen with the rows left from before a dispatch's launch blanked.
// The rows stay, so the cursor's row is the same one. A mark that no longer
// finds its rows is dropped: they are gone from the screen.
func (o *Observer) ownRows(key string, screen Screen) Screen {
	o.mu.Lock()
	defer o.mu.Unlock()
	mark := o.launches[key]
	if mark == nil {
		return screen
	}
	stale := staleRows(mark, screen.Lines)
	if stale == 0 {
		delete(o.launches, key)
		return screen
	}
	mark.used = true
	lines := make([]string, len(screen.Lines))
	copy(lines[stale:], screen.Lines[stale:])
	screen.Lines = lines
	return screen
}

// shellAgain drops the mark of a program that has ended: the shell is in front
// again, and the next program is one a person may start. o.mu is held.
func (o *Observer) shellAgain(key string) {
	if mark := o.launches[key]; mark != nil && mark.used {
		delete(o.launches, key)
	}
}
