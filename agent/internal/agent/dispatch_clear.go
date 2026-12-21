package agent

import (
	"context"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/charmbracelet/x/ansi"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
)

// clearPresses is how many times clearLine presses Ctrl-C at most. One is enough
// where the new prompt reads like the old one; a prompt that shows the last exit
// status, or a command typed over several rows, takes a second, and so does what the
// shell had open over its line, such as a search.
const clearPresses = 3

// clearWaits are clearLine's waits; a spec shortens them.
type clearWaits struct {
	// open is how long the shell has to come to its prompt: one that just started
	// still runs its start files.
	open time.Duration
	// answer is how long the key has to show on the screen, and prompt how long the
	// shell then has to draw its next prompt.
	answer, prompt time.Duration
	// still is how long a screen has to stay as it is where nothing else says that
	// the shell is done drawing.
	still time.Duration
	every time.Duration
}

var lineWaits = clearWaits{open: 10 * time.Second, answer: 1500 * time.Millisecond, prompt: 10 * time.Second, still: 400 * time.Millisecond, every: 40 * time.Millisecond}

// lineTarget is what clearLine needs of a dispatchTarget.
type lineTarget interface {
	look(ctx context.Context) (dispatchLook, error)
	press(ctx context.Context, seen dispatchLook, key string) error
}

// shellTable tells which program a session's first process is, and whether its line
// editor waits for a command (activity.LineEditorOpen).
type shellTable interface {
	ShellAtPrompt(pid int) (comm string, open, known bool)
}

// clearLine presses Ctrl-C at the shell in front, which drops what stands at its prompt
// and leaves it readable on the screen, and returns the look that shows the fresh line.
// A caller types its command under that look and no other.
//
// ⚠ CTRL-C ENDS WHAT READS THE TERMINAL, so it goes in only while the shell itself
// reads it key by key: its line editor is open (a shell still in its start files, or in a
// loop or a `wait` of its own, is in front as well), and the writer checks the foreground
// process group and the output again right before the byte. A command a person starts in
// between is not interrupted; the dispatch is refused.
//
// ⚠ `read -n1` OF THE SHELL READS KEY BY KEY TOO, and the terminal says nothing that tells
// it from the line editor: the key ends it, with the function it stands in. And bash
// --noediting never opens an editor: it answers NOT_SHELL.
//
// ⚠ A LINE THAT IS NOT KNOWN TO BE FRESH GETS NOTHING (newLine). The key can close
// something the shell drew over its line, such as a history search, and leave the line; a
// shell can ignore it. Three presses without a fresh line answer NOT_SHELL.
func clearLine(ctx context.Context, target lineTarget, shells shellTable, waits clearWaits) (dispatchLook, error) {
	var seen dispatchLook
	for press := 0; press < clearPresses; press++ {
		var err error
		if seen, err = openLine(ctx, target, shells, waits); err != nil {
			return seen, err
		}
		seen.guardOutput = true
		if err := target.press(ctx, seen, "ctrl-c"); err != nil {
			if code, _ := codeOf(err); code == "SEND_OUTPUT_CHANGED" {
				continue
			}
			return seen, err
		}
		now, fresh, err := lineAfter(ctx, target, shells, seen, waits)
		if err != nil {
			return now, err
		}
		if fresh {
			now.guardOutput = true
			return now, nil
		}
	}
	return seen, refuse("NOT_SHELL", "The shell's line could not be cleared for sure (Ctrl-C did not bring a new prompt); nothing was typed")
}

// shellLine is what a look says about the shell's prompt.
type shellLine struct {
	comm string
	// open says the shell waits for a command; a shell that cannot be asked is taken
	// to once its screen has stayed for clearWaits.still with something on its row.
	open bool
}

// prompts follows the shell's prompt over several looks.
type prompts struct {
	shells shellTable
	waits  clearWaits
	last   dispatchLook
	since  time.Time
}

func (p *prompts) read(now dispatchLook) shellLine {
	if p.since.IsZero() || !sameScreen(p.last, now) {
		p.last, p.since = now, time.Now()
	}
	if emptyShell(now) != nil {
		return shellLine{}
	}
	comm, open, known := p.shells.ShellAtPrompt(now.shellPID)
	drawn := shellRow(now.screen) != ""
	if known {
		// The editor opens a moment before it draws the prompt, which may be empty.
		return shellLine{comm: comm, open: open && (drawn || p.still())}
	}
	return shellLine{comm: comm, open: drawn && p.still()}
}

// still says the screen has stayed as it is for clearWaits.still.
func (p *prompts) still() bool { return time.Since(p.since) >= p.waits.still }

// openLine looks until the shell waits for a command.
func openLine(ctx context.Context, target lineTarget, shells shellTable, waits clearWaits) (dispatchLook, error) {
	line := prompts{shells: shells, waits: waits}
	for deadline := time.Now().Add(waits.open); ; {
		now, err := target.look(ctx)
		if outOfTime(err) {
			return now, noFreshLine()
		}
		if err != nil {
			return now, err
		}
		if line.read(now).open {
			return now, nil
		}
		if !time.Now().Before(deadline) {
			if err := emptyShell(now); err != nil {
				return now, err
			}
			return now, refuse("NOT_SHELL", "The shell is running something of its own, not waiting for a command; nothing was typed")
		}
		if err := pause(ctx, waits.every); err != nil {
			return now, err
		}
	}
}

// lineAfter looks at the shell after a Ctrl-C, until it shows its next prompt: fresh
// says that it is one, with nothing typed at it.
func lineAfter(ctx context.Context, target lineTarget, shells shellTable, before dispatchLook, waits clearWaits) (seen dispatchLook, fresh bool, err error) {
	line := prompts{shells: shells, waits: waits}
	pressed := time.Now()
	for {
		if err := pause(ctx, waits.every); err != nil {
			return before, false, err
		}
		now, err := target.look(ctx)
		if outOfTime(err) {
			return before, false, noFreshLine()
		}
		if err != nil {
			return now, false, err
		}
		at := line.read(now)
		answered := !sameScreen(before, now)
		switch {
		case answered && at.open:
			if newLine(before, now) {
				return now, true, nil
			}
			// Drawn, and not known as a fresh line: the next press tells.
			if line.still() {
				return now, false, nil
			}
		case !answered && at.open && at.comm == "fish" && line.still():
			// fish draws nothing for a Ctrl-C on an empty line, and takes its keys in
			// order: a text still there would go before anything typed after the key.
			return now, true, nil
		case !answered && time.Since(pressed) > waits.answer, time.Since(pressed) > waits.answer+waits.prompt:
			return now, false, nil
		}
	}
}

// noFreshLine is the refusal for a dispatch whose time ended before the shell had one.
func noFreshLine() error {
	return refuse("NOT_SHELL", "The shell did not come to a fresh line in time; nothing was typed")
}

func pause(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return noFreshLine()
	case <-timer.C:
		return nil
	}
}

// sameScreen says two looks show the same: the rows, the cursor, and no row or byte of
// output between them as far as the session's engine counts.
func sameScreen(a, b dispatchLook) bool {
	return a.outputSeq == b.outputSeq && a.scrolled == b.scrolled &&
		a.screen.CursorX == b.screen.CursorX && a.screen.CursorY == b.screen.CursorY && slices.Equal(a.screen.Lines, b.screen.Lines)
}

// shellRow is the cursor's row without the spaces at its end; the rows of a screen end
// at its last one with text.
func shellRow(screen activity.Screen) string { return rowAt(screen, screen.CursorY) }

func rowAt(screen activity.Screen, y int) string {
	if y < 0 || y >= len(screen.Lines) {
		return ""
	}
	return strings.TrimRight(screen.Lines[y], " ")
}

// newLine says the shell answered the key with its next prompt: one more copy of it, right
// below the line the key was pressed at, with nothing typed at it.
//
// ⚠ THE SAME ROW IS NOT A NEW LINE, and neither is the same row further down. Ctrl-C
// closes a search or a menu of zsh and leaves the text in the line. A shell that ignores
// the key leaves it too, and what a background job prints then moves the cursor to a blank
// row (bash), or has the shell draw its line again under the job's message, text and all
// (zsh). So the cursor has to be lower by the prompt's own rows and no other row: those
// between are the ones that stood above the old line. A prompt that draws nothing on its
// last row is known only by the `^C` the terminal shows where the key was pressed.
func newLine(before, now dispatchLook) bool {
	old, row := before.screen.CursorY, now.screen.CursorY
	step := row - old + scrolledBy(before, now)
	if step < 1 || step > 1 && step > min(old, row)+1 || !freshRow(before.screen, now.screen) {
		return false
	}
	if shellRow(now.screen) == "" {
		x := before.screen.CursorX
		return step == 1 && ansi.Cut(rowAt(now.screen, row-1), x, x+2) == "^C"
	}
	for i := 1; i < step; i++ {
		between := rowAt(now.screen, row-i)
		if jobMessage.MatchString(between) || zeroed(between) != zeroed(rowAt(before.screen, old-i)) {
			return false
		}
	}
	return true
}

// jobMessage is how a shell says that a background job ended. Several that end one after
// another leave the same rows but for their numbers, which zeroed takes out.
var jobMessage = regexp.MustCompile(`^\[[0-9]+\]`)

// scrolledBy is how many rows left the top of the screen between two looks. Both backends
// count them; a session engine from before that count, and a tmux pane that just shortened
// its history, are read off the rows above the old line. 0 where those did not move, which
// is also what a screen of nothing but the same prompt reads like.
func scrolledBy(before, now dispatchLook) int {
	if by := now.scrolled - before.scrolled; by > 0 {
		return by
	}
	old := before.screen.CursorY
	for by := 0; by < old; by++ {
		moved := false
		for y := by; y < old && !moved; y++ {
			moved = rowAt(before.screen, y) != rowAt(now.screen, y-by)
		}
		if !moved {
			return by
		}
	}
	return 0
}

// zeroed is text with every digit read as 0.
func zeroed(text string) string {
	return strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return '0'
		}
		return r
	}, text)
}

// freshRow says the cursor's row now holds a prompt and nothing typed after it, told by
// the row the cursor was on before the key: the same prompt, with or without the text
// that stood there. A prompt that differs from it (an exit status, the first row of a
// command typed over several) is not known by one press and is by the next, which
// compares two fresh lines. Digits count as equal, for a prompt with a clock.
func freshRow(before, now activity.Screen) bool {
	old, row := zeroed(shellRow(before)), zeroed(shellRow(now))
	if strings.HasPrefix(old, row) {
		return true
	}
	// A prompt at the right edge as well: what stands left of the cursor is compared,
	// and what stands right of it has to be apart from it.
	head, rest := ansi.Cut(row, 0, now.CursorX), ansi.Cut(row, now.CursorX, ansi.StringWidth(row))
	head = strings.TrimRight(head, " ")
	return head != "" && strings.HasPrefix(rest, "  ") && strings.HasPrefix(old, head)
}
