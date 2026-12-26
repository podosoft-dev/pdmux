// Package sys runs child processes, always bounded.
//
// WHY EVERY CALL IS BOUNDED: the collector runs on someone's working machine. A
// wedged `tmux`, or a repository on a stalled NFS mount, must cost this pass its own
// result and never the whole loop — so a timeout is a required argument rather than an
// option, and a missing binary is an ordinary result rather than an error to handle.
//
// This is a port of apps/agent/src/sys/exec.ts and keeps its shape on purpose: the
// callers were written against these four flags (code / notFound / timedOut / output),
// and every collector decides what to do from them rather than from an error string.
package sys

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/mask"
)

// DefaultMaxOutput caps what one command may hand back. A runaway producer must not
// grow the agent's heap — the agent lives on a machine somebody else is working on.
const DefaultMaxOutput = 32 << 20 // 32 MiB

// Result is everything a caller needs to decide, without inspecting an error type.
type Result struct {
	// Code is the exit status, or -1 when the process was killed or never started.
	Code   int
	Stdout string
	Stderr string
	// NotFound reports that the binary is not installed. Callers read this as
	// "this host does not have git/tmux", which is a fact to report, not a failure.
	NotFound bool
	TimedOut bool
	// StdoutCut and StderrCut count the bytes a stream lost to MaxOutput: its end, or
	// with KeepTail its middle. Zero means the stream is whole.
	StdoutCut int64
	StderrCut int64
}

// Options mirrors the TypeScript signature. TimeoutMs has no default on purpose:
// picking one here is how an unbounded call sneaks in.
type Options struct {
	TimeoutMs int
	Dir       string
	// Env replaces the environment when non-nil. Nil inherits the agent's own, which
	// is what every current caller wants.
	Env []string
	// MaxOutput overrides DefaultMaxOutput. Zero means the default.
	MaxOutput int
	// KeepTail keeps the start and the end of a stream longer than MaxOutput, with a
	// line saying how much was cut between them, instead of its first MaxOutput bytes.
	// A long build or test run puts its verdict last; a stream cut at the end loses it.
	KeepTail bool
	// Stdin is the command's standard input; nil gives it none. Text that must
	// not appear in the process table goes here rather than in args, which any
	// local user can read.
	Stdin io.Reader
	// WatchStdout and WatchStderr are given a copy of each stream as it arrives; nil for
	// nobody. The Result is the same bytes with and without them. ⚠ THE COMMAND WRITES
	// THROUGH THEM: one that blocks blocks it, and its error is not looked at.
	WatchStdout io.Writer
	WatchStderr io.Writer
	// Hide are texts that neither the Result nor a watcher gets: *** stands where each was
	// (internal/mask). They are hidden before a long stream is cut, so no part of one is left
	// at the cut. A watcher waits for text that may be the start of one, for mask.Pause.
	Hide []string
	// ExtraFiles are open files the command inherits, from descriptor 3 on. Not on Windows,
	// where a command given one does not start.
	ExtraFiles []*os.File
	// Started is told the command's process id once it runs.
	Started func(pid int)
}

// hidden puts a writer before out that hides texts, and end tells it that nothing follows.
func hidden(out io.Writer, texts []string, pause time.Duration) (through io.Writer, end func()) {
	if out == nil || len(texts) == 0 {
		return out, func() {}
	}
	writer := mask.NewWriter(out, texts, pause)
	return writer, writer.End
}

// watchedOutput copies what it is given to a watcher, whose answer never reaches the command.
type watchedOutput struct{ out, watch io.Writer }

func (w watchedOutput) Write(p []byte) (int, error) {
	n, err := w.out.Write(p)
	_, _ = w.watch.Write(p)
	return n, err
}

func watched(out, watch io.Writer) io.Writer {
	if watch == nil {
		return out
	}
	return watchedOutput{out, watch}
}

// outputBuffer is where one stream of a child process goes.
type outputBuffer interface {
	io.Writer
	// Text is what the caller gets, and cut how many bytes of the stream it lacks.
	Text() (text string, cut int64)
}

// cappedBuffer stops writing once it holds Limit bytes. It never returns an error for
// the overflow: a truncated `git log` is a usable answer, while a failed one is not,
// and the caller's own caps (DIFF_CAPS and friends) are what make truncation visible.
type cappedBuffer struct {
	buf   bytes.Buffer
	Limit int
	cut   int64
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	room := c.Limit - c.buf.Len()
	if room <= 0 {
		c.cut += int64(len(p))
		return len(p), nil
	}
	if len(p) > room {
		c.buf.Write(p[:room])
		c.cut += int64(len(p) - room)
		return len(p), nil
	}
	c.buf.Write(p)
	return len(p), nil
}

func (c *cappedBuffer) Text() (string, int64) { return c.buf.String(), c.cut }

// cutMarkerRoom is what headTailBuffer sets aside for the line between the two ends.
const cutMarkerRoom = 64

// headTailBuffer keeps the first and the last bytes of a stream in bounded memory.
// Its text is never longer than Limit: the whole stream when it fits, otherwise its
// start, a line saying how many bytes were cut, and its end.
//
// ⚠ BOTH ENDS, NOT ONE. The start holds a command's first complaint and the end its
// verdict (a test suite's summary, a hook's "failed to push"). Keeping only the start
// lost a pre-push hook's verdict at 100 KiB of output, and the run said only "exit 1".
type headTailBuffer struct {
	Limit int
	head  []byte
	tail  []byte
	total int64
}

func (b *headTailBuffer) headSize() int { return (b.Limit - cutMarkerRoom) / 2 }

func (b *headTailBuffer) Write(p []byte) (int, error) {
	n := len(p)
	b.total += int64(n)
	if room := b.headSize() - len(b.head); room > 0 {
		if len(p) <= room {
			b.head = append(b.head, p...)
			return n, nil
		}
		b.head = append(b.head, p[:room]...)
		p = p[room:]
	}
	// The tail keeps what a stream that still fits would need; trimming only once it is
	// twice that keeps the copying amortised.
	keep := b.Limit - b.headSize()
	b.tail = append(b.tail, p...)
	if len(b.tail) > 2*keep {
		b.tail = append(b.tail[:0], b.tail[len(b.tail)-keep:]...)
	}
	return n, nil
}

func (b *headTailBuffer) Text() (string, int64) {
	if b.total <= int64(b.Limit) {
		return string(b.head) + string(b.tail), 0
	}
	head := b.head
	// A cut can fall inside a character: drop its pieces rather than hand on bytes that
	// are not text.
	if i := lastRuneStart(head); i >= 0 && !utf8.FullRune(head[i:]) {
		head = head[:i]
	}
	tail := b.tail
	if size := b.Limit - cutMarkerRoom - b.headSize(); len(tail) > size {
		tail = tail[len(tail)-size:]
	}
	for len(tail) > 0 && !utf8.RuneStart(tail[0]) {
		tail = tail[1:]
	}
	cut := b.total - int64(len(head)) - int64(len(tail))
	return string(head) + CutMark(cut) + string(tail), cut
}

// CutMark is the line that stands for n bytes that were left out of an output. Readers of an
// output know it by this form.
func CutMark(n int64) string { return fmt.Sprintf("\n… %d bytes cut …\n", n) }

// lastRuneStart is the index of the last byte that starts a character, or -1.
func lastRuneStart(b []byte) int {
	for i := len(b) - 1; i >= 0 && i >= len(b)-utf8.UTFMax; i-- {
		if utf8.RuneStart(b[i]) {
			return i
		}
	}
	return -1
}

// Run executes file with args and never returns an error for the process's own
// behaviour — only the Result says what happened.
//
// SIGKILL, not SIGTERM, on timeout: the reason a command is being killed here is that
// it stopped responding, and a process ignoring the clock has no reason to honour a
// polite signal. The TypeScript used `killSignal: 'SIGKILL'` for the same reason.
func Run(ctx context.Context, file string, args []string, options Options) Result {
	limit := options.MaxOutput
	if limit <= 0 {
		limit = DefaultMaxOutput
	}

	runCtx, cancel := context.WithTimeout(ctx, time.Duration(options.TimeoutMs)*time.Millisecond)
	defer cancel()

	cmd := exec.CommandContext(runCtx, file, args...)
	cmd.Dir = options.Dir
	cmd.Env = options.Env
	cmd.Stdin = options.Stdin
	cmd.ExtraFiles = options.ExtraFiles
	cmd.WaitDelay = time.Second
	// exec.CommandContext sends os.Kill by default; state it so a future edit that
	// switches to SIGTERM has to argue with this comment first.
	cmd.Cancel = func() error { return cmd.Process.Kill() }

	stdout, stderr := newOutputBuffer(limit, options.KeepTail), newOutputBuffer(limit, options.KeepTail)
	var ends []func()
	stream := func(out, watch io.Writer) io.Writer {
		out, end := hidden(out, options.Hide, 0)
		watch, endWatch := hidden(watch, options.Hide, mask.Pause)
		ends = append(ends, end, endWatch)
		return watched(out, watch)
	}
	cmd.Stdout = stream(stdout, options.WatchStdout)
	cmd.Stderr = stream(stderr, options.WatchStderr)

	err := cmd.Start()
	if err == nil {
		if options.Started != nil {
			options.Started(cmd.Process.Pid)
		}
		err = cmd.Wait()
	}
	for _, end := range ends {
		end()
	}
	result := Result{Code: 0}
	result.Stdout, result.StdoutCut = stdout.Text()
	result.Stderr, result.StderrCut = stderr.Text()
	if err == nil {
		return result
	}

	// The deadline is checked before the error is classified: a killed process reports
	// "signal: killed", which is indistinguishable from a real SIGKILL without it.
	result.TimedOut = errors.Is(runCtx.Err(), context.DeadlineExceeded)
	result.Code = -1

	var exitErr *exec.ExitError
	switch {
	case errors.Is(err, exec.ErrNotFound):
		result.NotFound = true
	case errors.As(err, &exitErr):
		result.Code = exitErr.ExitCode() // -1 when killed by a signal, which is correct here
	case errors.Is(err, exec.ErrWaitDelay):
		// The command ended by itself with 0 and left a process behind that still holds its
		// output. That process is nobody's failure: the command's own end is the answer, also
		// when the deadline passed while this waited for the rest of the output. A command the
		// deadline stopped never comes here: it gives the context's error.
		result.Code, result.TimedOut = cmd.ProcessState.ExitCode(), false
	}
	// A PATH lookup failure surfaces at Run() rather than Command() in Go; catch the
	// wrapped form too so `notFound` stays as reliable as ENOENT was in Node.
	var pathErr *exec.Error
	if errors.As(err, &pathErr) && errors.Is(pathErr.Err, exec.ErrNotFound) {
		result.NotFound = true
	}
	return result
}

func newOutputBuffer(limit int, keepTail bool) outputBuffer {
	if keepTail && limit > 2*cutMarkerRoom {
		return &headTailBuffer{Limit: limit}
	}
	return &cappedBuffer{Limit: limit}
}

// Which reports whether a binary is on PATH. Callers use it for the diagnostics that
// tell an operator *why* a card is missing sessions or repositories, so "absent" has
// to be an answer rather than an error.
func Which(name string) (string, bool) {
	// ⚠ NOT `exec.LookPath` ALONE. Under a service manager PATH is a handful of
	// system directories, so a tool the operator installed for themselves reads as
	// absent — and `doctor` then reports "missing" for something sitting right
	// there. ResolveBinary looks where a login shell would.
	resolved := ResolveBinary(name, "")
	if !IsProgram(resolved) {
		return "", false
	}
	return resolved, true
}

// TmuxUTF8 puts tmux's `-u` in front of a command line.
//
// ⚠ WITHOUT A UTF-8 LOCALE TMUX REWRITES ITS OWN OUTPUT. tmux 3.4 prints every
// control character and every non-ASCII byte of a command's output as `_` when
// neither LANG nor LC_* names UTF-8, which is the environment of a service
// started with no locale. A format that separates fields with a tab then comes
// back as one field, and a path with a Korean folder in it comes back with
// underscores. `-u` makes tmux write UTF-8 whatever the locale says (measured on
// tmux 3.4 with `env -i`: `$0\t/path` with it, `$0_/path` without). Every tmux
// call whose output the agent parses goes through here, so the answer does not
// depend on how the agent was started.
func TmuxUTF8(args ...string) []string {
	return append([]string{"-u"}, args...)
}

// NoTmuxServer is whether a failed list is tmux saying there is no server: a
// socket nobody listens on, or none at all. tmux 3.4 words them so, in English
// whatever the locale (it sets no LC_MESSAGES).
func NoTmuxServer(result Result) bool {
	if result.TimedOut || result.Code != 1 {
		return false
	}
	message := strings.TrimSpace(result.Stderr)
	return strings.HasPrefix(message, "no server running on ") ||
		strings.HasPrefix(message, "error connecting to ") && strings.HasSuffix(message, "(No such file or directory)")
}

// TmuxSaysNone is whether a failed tmux command is tmux's answer that what it was asked about is not
// there: no server (NoTmuxServer), or none of its sessions, windows or panes.
//
// ⚠ THE EXIT CODE DOES NOT SAY SO: tmux 3.4 ends with 1 for every failure. A server that exits while
// it is asked ("server exited unexpectedly") and a socket this user may not open ("Permission
// denied") say nothing of the sessions.
func TmuxSaysNone(result Result) bool {
	if result.TimedOut || result.Code != 1 {
		return false
	}
	message := strings.TrimSpace(result.Stderr)
	return NoTmuxServer(result) ||
		strings.HasPrefix(message, "can't find session: ") ||
		strings.HasPrefix(message, "can't find window: ") ||
		strings.HasPrefix(message, "can't find pane: ")
}
