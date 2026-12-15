package term

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// muxInstalled is the lookup these specs run with.
//
// ⚠ INJECTED RATHER THAN INHERITED. Every spec below is about relaying bytes, not
// about what is installed where the spec happens to run — and the manager now
// refuses a `session` open on a host with no multiplexer. Reading the real host
// would make this file pass or fail on whether the machine has tmux, which is a
// fact none of these tests are about.
func muxInstalled(string) (string, bool) { return "/usr/bin/tmux", true }

// fakePty is a pty a spec drives by hand — no shell, no /dev/pts, no cleanup.
// It honours the ordering contract Process states (Output closes before Exit
// delivers), because the relay's exit path depends on it.
type fakePty struct {
	mu      sync.Mutex
	written []string
	resizes [][2]int
	killed  bool

	output chan []byte
	exit   chan *int
	once   sync.Once
}

func newFakePty() *fakePty {
	return &fakePty{output: make(chan []byte, 256), exit: make(chan *int, 1)}
}

func (f *fakePty) Pid() *int { pid := 4242; return &pid }

func (f *fakePty) Write(data string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.written = append(f.written, data)
	return nil
}

func (f *fakePty) Resize(cols, rows int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.resizes = append(f.resizes, [2]int{cols, rows})
	return nil
}

// Kill ends the process, as a real one does: the relay's own bookkeeping must
// not depend on a fake that stays alive after being killed.
func (f *fakePty) Kill() {
	f.mu.Lock()
	f.killed = true
	f.mu.Unlock()
	f.die(nil)
}

func (f *fakePty) Output() <-chan []byte { return f.output }
func (f *fakePty) Exit() <-chan *int     { return f.exit }

func (f *fakePty) emit(chunk string) { f.output <- []byte(chunk) }

func (f *fakePty) die(code *int) {
	f.once.Do(func() {
		close(f.output)
		f.exit <- code
		close(f.exit)
	})
}

func (f *fakePty) state() (written []string, resizes [][2]int, killed bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.written...), append([][2]int(nil), f.resizes...), f.killed
}

type harness struct {
	manager *Manager
	pty     *fakePty

	mu     sync.Mutex
	frames []protocol.TerminalServerFrame
}

func (h *harness) sent() []protocol.TerminalServerFrame {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]protocol.TerminalServerFrame(nil), h.frames...)
}

func (h *harness) forget() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.frames = nil
}

func (h *harness) outputs() []*protocol.TerminalOutput {
	var out []*protocol.TerminalOutput
	for _, frame := range h.sent() {
		if output, ok := frame.(*protocol.TerminalOutput); ok {
			out = append(out, output)
		}
	}
	return out
}

func (h *harness) hasOutput() bool { return len(h.outputs()) > 0 }

// openManager opens one terminal backed by a fake pty.
func openManager(t *testing.T, maxPendingBytes int, flushInterval time.Duration) *harness {
	t.Helper()
	h := &harness{pty: newFakePty()}
	h.manager = NewManager(Options{
		Which: muxInstalled,
		Send: func(frame protocol.TerminalServerFrame) {
			h.mu.Lock()
			h.frames = append(h.frames, frame)
			h.mu.Unlock()
		},
		Spawn:           func(Spec) (Process, error) { return h.pty, nil },
		FlushInterval:   flushInterval,
		MaxPendingBytes: maxPendingBytes,
	})
	name := "main"
	h.manager.Handle(&protocol.TerminalOpen{
		Type:   protocol.TermOpen,
		TermID: "t1",
		Target: sessionTarget(&name),
	})
	t.Cleanup(func() { h.pty.die(nil) })
	return h
}

func TestManagerOutput(t *testing.T) {
	/**
	 * ⚠ THE FIRST BYTE IS NOT THE ONE TO COALESCE. A remote terminal has no local
	 * echo, so the character somebody just typed appears only after it has been to
	 * the host and back — measured at ~55 ms on the live deployment, the same as ssh
	 * to that machine. Holding it for the flush interval on top of that spent a third
	 * of the budget buffering a byte with nothing to buffer it against.
	 *
	 * The interval here is a whole second so the assertion cannot be read as timing
	 * noise: before the leading-edge flush, nothing arrived until that second was up.
	 */
	t.Run("[TC-PDTERM-024] answers a quiet pane at once, without holding the byte", func(t *testing.T) {
		h := openManager(t, MaxPendingBytes, time.Second)
		ready, ok := h.sent()[0].(*protocol.TerminalReady)
		if !ok || ready.TermID != "t1" || ready.Pid == nil || *ready.Pid != 4242 {
			t.Fatalf("first frame = %#v, want ready", h.sent()[0])
		}
		h.pty.emit("x")
		waitFor(t, 300*time.Millisecond, "the echo, well inside the flush interval", h.hasOutput)
		if got := h.outputs()[0].Data; got != "x" {
			t.Fatalf("first frame = %q, want the byte on its own", got)
		}
	})

	t.Run("[TC-PDTERM-024] coalesces the rest of a burst instead of framing each write", func(t *testing.T) {
		h := openManager(t, MaxPendingBytes, 50*time.Millisecond)
		for i := 0; i < 50; i++ {
			h.pty.emit(fmt.Sprintf("chunk-%d ", i))
		}
		// Wait for the whole burst rather than for the first frame: the leading edge
		// means output exists immediately, and a check that stopped there would be
		// asserting against a burst still in flight.
		waitFor(t, ptyTimeout, "the whole burst", func() bool {
			joined := ""
			for _, output := range h.outputs() {
				joined += output.Data
			}
			return strings.Contains(joined, "chunk-49 ")
		})

		outputs := h.outputs()
		// ⚠ THE POINT IS THE RATIO, NOT THE NUMBER ONE. Fifty writes must not become
		// fifty frames — that is what would spend the socket on framing overhead. The
		// leading edge costs exactly one extra frame per burst, and this is the
		// assertion that would catch coalescing being lost altogether.
		if len(outputs) > 3 {
			t.Fatalf("%d output frames for 50 writes, want the burst coalesced", len(outputs))
		}
		joined := ""
		for _, output := range outputs {
			joined += output.Data
			if output.Dropped != 0 {
				t.Fatalf("dropped = %d on a pane well under its cap", output.Dropped)
			}
		}
		if !strings.Contains(joined, "chunk-0 ") || !strings.Contains(joined, "chunk-49 ") {
			t.Fatalf("frames lost part of the burst: %q", joined)
		}
	})

	/**
	 * ⚠ THE INTERVAL IS LONG ON PURPOSE, so the producer is GUARANTEED to outrun the
	 * flush. It used to be 10 ms, which was fine while every byte waited for the
	 * timer — the ten writes always piled up together. With the leading-edge flush
	 * the backlog is smaller by design, and at 10 ms the writes could land in
	 * separate windows, each under the cap: the test then failed about a third of the
	 * time, reporting "dropped nothing" for an implementation that was correct.
	 *
	 * Half a second makes the pile-up a fact rather than a race. The first write goes
	 * out on the leading edge; the other nine have to share one window and 64 bytes.
	 */
	t.Run("[TC-PDTERM-025] caps what is in flight and reports the loss out of band", func(t *testing.T) {
		h := openManager(t, 64, 500*time.Millisecond)
		for i := 0; i < 10; i++ {
			h.pty.emit(strings.Repeat("x", 50))
		}
		waitFor(t, ptyTimeout, "the window to close on the capped remainder", func() bool {
			return len(h.outputs()) >= 2
		})

		total := 0
		for _, output := range h.outputs() {
			total += output.Dropped
			// The count travels in its own field — a marker inside `data` would land
			// in the middle of an escape sequence and corrupt the pane it was
			// reporting on.
			if strings.Trim(output.Data, "x") != "" {
				t.Fatalf("something was injected into the stream: %q", output.Data)
			}
		}
		if total == 0 {
			t.Fatal("500 bytes through a 64 byte cap dropped nothing")
		}
	})

	t.Run("[TC-PDTERM-027] counts the loss once per flush, and a quiet pane reports zero", func(t *testing.T) {
		// Same reason as TC-PDTERM-025 above: the pile-up has to be certain, not likely.
		h := openManager(t, 64, 500*time.Millisecond)
		for i := 0; i < 10; i++ {
			h.pty.emit(strings.Repeat("y", 50))
		}
		waitFor(t, ptyTimeout, "the window to close on the capped remainder", func() bool {
			return len(h.outputs()) >= 2
		})

		announced := 0
		for _, output := range h.outputs() {
			if output.Dropped > 0 {
				announced++
			}
		}
		if announced != 1 {
			t.Fatalf("%d frames carried a drop count, want exactly one per flush", announced)
		}

		h.forget()
		h.pty.emit("z")
		waitFor(t, ptyTimeout, "the next flush", h.hasOutput)
		if next := h.outputs()[0]; next.Dropped != 0 {
			// Repeating the last count forever would have every later frame claim a
			// loss that already happened.
			t.Fatalf("a quiet pane reported dropped = %d", next.Dropped)
		}
	})

	t.Run("[TC-PDTERM-027] adopts a new buffer cap from the server, live", func(t *testing.T) {
		h := openManager(t, 64, 10*time.Millisecond)
		if got := h.manager.BufferBytes(); got != 64 {
			t.Fatalf("bufferBytes = %d", got)
		}
		h.manager.SetBufferBytes(1 << 20)
		if got := h.manager.BufferBytes(); got != 1<<20 {
			t.Fatalf("bufferBytes after raise = %d", got)
		}
		h.manager.SetBufferBytes(0) // nonsense is ignored, not applied
		if got := h.manager.BufferBytes(); got != 1<<20 {
			t.Fatalf("bufferBytes after a zero = %d", got)
		}
	})

	// Untagged: framing at a byte offset is new. The TypeScript sliced a JS
	// string, so its 64 KiB boundary fell on UTF-16 code units; here it falls on
	// bytes, and a sequence cut in half becomes U+FFFD the moment the frame is
	// JSON encoded.
	t.Run("never splits a UTF-8 sequence across output frames", func(t *testing.T) {
		h := openManager(t, 8<<20, 10*time.Millisecond)
		// 3 bytes per rune, so no multiple of the frame size lands on a boundary.
		burst := strings.Repeat("한", (MaxFrameBytes*2)/3)
		h.pty.emit(burst)
		waitFor(t, ptyTimeout, "the whole burst", func() bool {
			total := 0
			for _, output := range h.outputs() {
				total += len(output.Data)
			}
			return total >= len(burst)
		})

		var rebuilt strings.Builder
		for _, output := range h.outputs() {
			if !utf8.ValidString(output.Data) {
				t.Fatalf("frame of %d bytes is not valid UTF-8", len(output.Data))
			}
			rebuilt.WriteString(output.Data)
		}
		if rebuilt.String() != burst {
			t.Fatalf("stream did not survive framing (%d bytes out of %d)", rebuilt.Len(), len(burst))
		}
	})
}

func TestManagerLifecycle(t *testing.T) {
	t.Run("[TC-PDTERM-026] forwards input and resize, then reports the exit", func(t *testing.T) {
		h := openManager(t, MaxPendingBytes, 10*time.Millisecond)
		h.manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "t1", Data: "ls\n"})
		h.manager.Handle(&protocol.TerminalResize{Type: protocol.TermResize, TermID: "t1", Cols: 120, Rows: 40})

		written, resizes, _ := h.pty.state()
		if len(written) != 1 || written[0] != "ls\n" {
			t.Fatalf("written = %q", written)
		}
		if len(resizes) != 1 || resizes[0] != [2]int{120, 40} {
			t.Fatalf("resizes = %v", resizes)
		}
		// A frame for a terminal that does not exist is ignored, not a panic: the
		// browser can always be one frame behind a pane that just died.
		h.manager.Handle(&protocol.TerminalInput{Type: protocol.TermInput, TermID: "gone", Data: "x"})

		code := 0
		h.pty.die(&code)
		waitFor(t, ptyTimeout, "the exit frame", func() bool {
			frames := h.sent()
			exit, ok := frames[len(frames)-1].(*protocol.TerminalExit)
			return ok && exit.TermID == "t1" && exit.Code != nil && *exit.Code == 0
		})
		if h.manager.Count() != 0 {
			t.Fatalf("count = %d after the child exited", h.manager.Count())
		}
	})

	t.Run("[TC-PDTERM-026] kills every pty when the socket drops", func(t *testing.T) {
		h := openManager(t, MaxPendingBytes, 10*time.Millisecond)
		h.manager.CloseAll()
		if _, _, killed := h.pty.state(); !killed {
			t.Fatal("closeAll left a pty running")
		}
		if h.manager.Count() != 0 {
			t.Fatalf("count = %d after closeAll", h.manager.Count())
		}
	})

	t.Run("[TC-PDTERM-026] flushes what the shell wrote last before the exit frame", func(t *testing.T) {
		h := openManager(t, MaxPendingBytes, time.Hour) // never flushes on the timer
		h.pty.emit("goodbye")
		code := 3
		h.pty.die(&code)
		waitFor(t, ptyTimeout, "the exit frame", func() bool {
			frames := h.sent()
			_, ok := frames[len(frames)-1].(*protocol.TerminalExit)
			return ok
		})
		// The last screen of a session is the part somebody is reading; it must not
		// race the exit frame and lose.
		outputs := h.outputs()
		if len(outputs) == 0 || outputs[0].Data != "goodbye" {
			t.Fatalf("outputs = %v, want the tail flushed before exit", outputs)
		}
	})

	t.Run("[TC-PDTERM-026] answers an unopenable target with an error frame", func(t *testing.T) {
		h := &harness{}
		h.manager = NewManager(Options{
			Which: muxInstalled,
			Send: func(frame protocol.TerminalServerFrame) {
				h.mu.Lock()
				h.frames = append(h.frames, frame)
				h.mu.Unlock()
			},
			Spawn: func(Spec) (Process, error) { return nil, errors.New("no pty available") },
		})
		name := "main"
		h.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "bad", Target: sessionTarget(&name)})

		failure, ok := h.sent()[0].(*protocol.TerminalError)
		if !ok || failure.TermID != "bad" || !strings.Contains(failure.Message, "no pty available") {
			t.Fatalf("first frame = %#v, want an error naming the failure", h.sent()[0])
		}
		if h.manager.Count() != 0 {
			t.Fatalf("a failed open left %d terminals behind", h.manager.Count())
		}
	})

	t.Run("[TC-PDTERM-023][TC-PDTERM-026] answers a refused session name with an error frame", func(t *testing.T) {
		h := &harness{}
		spawned := 0
		h.manager = NewManager(Options{
			Which: muxInstalled,
			Send: func(frame protocol.TerminalServerFrame) {
				h.mu.Lock()
				h.frames = append(h.frames, frame)
				h.mu.Unlock()
			},
			Spawn: func(Spec) (Process, error) { spawned++; return newFakePty(), nil },
		})
		hostile := "a; rm -rf /"
		h.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "bad", Target: sessionTarget(&hostile)})

		failure, ok := h.sent()[0].(*protocol.TerminalError)
		if !ok || !strings.Contains(failure.Message, "invalid session name") {
			t.Fatalf("first frame = %#v, want the refusal", h.sent()[0])
		}
		if spawned != 0 {
			t.Fatal("a refused name still reached a pty")
		}
	})

	t.Run("[TC-PDTERM-026] ignores a duplicate open for a live terminal", func(t *testing.T) {
		h := openManager(t, MaxPendingBytes, 10*time.Millisecond)
		name := "main"
		// A duplicate open is a reconnect that raced the old socket's teardown; the
		// live pane keeps running rather than being replaced by a second pty.
		h.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t1", Target: sessionTarget(&name)})
		if h.manager.Count() != 1 {
			t.Fatalf("count = %d after a duplicate open", h.manager.Count())
		}
		if len(h.sent()) != 1 {
			t.Fatalf("a duplicate open produced %d frames, want only the first ready", len(h.sent()))
		}
	})
}

func TestManagerWindowSizePolicy(t *testing.T) {
	listMain := "list-windows -t =main "
	listOther := "list-windows -t =other "
	answer := func(line string) (string, error) {
		switch {
		case strings.HasPrefix(line, "show-options"):
			return "latest\n", nil
		case strings.HasPrefix(line, "list-windows"):
			return "@1 inherit\n", nil
		}
		return "", nil
	}

	t.Run("[TC-PDTERM-023] restores a session's window after its last pdmux viewer exits", func(t *testing.T) {
		tmux := &fakeTmux{answer: answer}
		var spawned []*fakePty
		manager := NewManager(Options{
			Which: muxInstalled,
			Tmux:  tmux.run,
			Spawn: func(Spec) (Process, error) {
				p := newFakePty()
				spawned = append(spawned, p)
				return p, nil
			},
		})
		open := func(termID string, target protocol.TerminalTarget) *fakePty {
			manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: termID, Target: target})
			return spawned[len(spawned)-1]
		}
		main, other := "main", "other"
		open("a", sessionTarget(&main))
		b := open("b", sessionTarget(&main))
		open("c", shellTarget())
		open("d", sessionTarget(&other))

		if tmux.count(showMain) != 1 || tmux.count("show-options") != 2 {
			t.Fatalf("want one save per session before its first viewer, got %q", tmux.recorded())
		}
		// Main's restore needs both viewers released, so a restore after the first
		// would show up as a second call.
		manager.Close("a")
		b.die(nil)
		waitFor(t, ptyTimeout, "main's restore", func() bool { return tmux.count(listMain) == 1 })
		if tmux.count(listOther) != 0 {
			t.Fatalf("restored a session that still has a viewer: %q", tmux.recorded())
		}
		if !slices.Contains(tmux.recorded(), "set-option -w -u -t @1 window-size ; set-option -w -u -t @1 @pdmux-window-size") {
			t.Fatalf("the marked window was not restored: %q", tmux.recorded())
		}
		manager.CloseAll()
		waitFor(t, ptyTimeout, "other's restore", func() bool { return tmux.count(listOther) == 1 })
		waitFor(t, ptyTimeout, "every pane to exit", func() bool { return manager.Count() == 0 })
		if tmux.count("list-windows") != 2 {
			t.Fatalf("want one restore per session, got %q", tmux.recorded())
		}
	})

	t.Run("[TC-PDTERM-023] a failed open gives its viewer back", func(t *testing.T) {
		tmux := &fakeTmux{answer: answer}
		manager := NewManager(Options{
			Which: muxInstalled,
			Tmux:  tmux.run,
			Spawn: func(Spec) (Process, error) { return nil, errors.New("no pty available") },
		})
		main := "main"
		manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "bad", Target: sessionTarget(&main)})
		if tmux.count(showMain) != 1 || tmux.count(listMain) != 1 {
			t.Fatalf("want the save undone at once, got %q", tmux.recorded())
		}
	})
}

// Untagged: remembering a pane's kind is new — it exists so a remote update can
// warn in numbers ("2 shells will be killed, 3 sessions will re-attach") instead
// of the one sentence that covers both cases. No existing TC pins it.
func TestManagerCounts(t *testing.T) {
	t.Run("counts each open pane by what it attached to", func(t *testing.T) {
		var ptys []*fakePty
		manager := NewManager(Options{
			Which: muxInstalled,
			Send:  func(protocol.TerminalServerFrame) {},
			Spawn: func(Spec) (Process, error) {
				p := newFakePty()
				ptys = append(ptys, p)
				return p, nil
			},
		})
		t.Cleanup(func() {
			for _, p := range ptys {
				p.die(nil)
			}
		})

		if shell, session := manager.Counts(); shell != 0 || session != 0 {
			t.Fatalf("an idle manager counts %d/%d panes", shell, session)
		}

		name := "main"
		manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "s1", Target: shellTarget()})
		manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "m1", Target: sessionTarget(&name)})
		// A target whose kind never arrived is opened as a session by ResolveTarget,
		// so it has to be COUNTED as one: counting it as a shell would warn about
		// work a restart does not actually end.
		manager.Handle(&protocol.TerminalOpen{
			Type:   protocol.TermOpen,
			TermID: "m2",
			Target: protocol.TerminalTarget{Cols: 80, Rows: 24},
		})

		shell, session := manager.Counts()
		if shell != 1 || session != 2 {
			t.Fatalf("counts = %d shell / %d session, want 1/2", shell, session)
		}

		// A closed pane stops counting: the numbers are about what a restart would
		// cost RIGHT NOW, and a stale count is worse than none.
		manager.Close("m1")
		if shell, session := manager.Counts(); shell != 1 || session != 1 {
			t.Fatalf("counts = %d/%d after closing a session pane, want 1/1", shell, session)
		}
		manager.CloseAll()
		if shell, session := manager.Counts(); shell != 0 || session != 0 {
			t.Fatalf("counts = %d/%d after closeAll", shell, session)
		}
	})
}

// Untagged: MAX_TERMINALS predates the port but no TC pinned it — the refusal is
// only documented in docs/OPERATIONS.md, by the exact string a pane prints.
func TestManagerLimit(t *testing.T) {
	t.Run("refuses to open more terminals than the host guard allows", func(t *testing.T) {
		var mu sync.Mutex
		var frames []protocol.TerminalServerFrame
		ptys := make([]*fakePty, 0, MaxTerminals)
		manager := NewManager(Options{
			Which: muxInstalled,
			Send: func(frame protocol.TerminalServerFrame) {
				mu.Lock()
				frames = append(frames, frame)
				mu.Unlock()
			},
			Spawn: func(Spec) (Process, error) {
				p := newFakePty()
				ptys = append(ptys, p)
				return p, nil
			},
		})
		t.Cleanup(func() {
			for _, p := range ptys {
				p.die(nil)
			}
		})

		name := "main"
		for i := 0; i < MaxTerminals; i++ {
			manager.Handle(&protocol.TerminalOpen{
				Type:   protocol.TermOpen,
				TermID: fmt.Sprintf("t%d", i),
				Target: sessionTarget(&name),
			})
		}
		if manager.Count() != MaxTerminals {
			t.Fatalf("count = %d, want %d", manager.Count(), MaxTerminals)
		}

		manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "one-too-many", Target: sessionTarget(&name)})
		if manager.Count() != MaxTerminals {
			t.Fatalf("count = %d after the refusal", manager.Count())
		}

		mu.Lock()
		last := frames[len(frames)-1]
		mu.Unlock()
		failure, ok := last.(*protocol.TerminalError)
		if !ok || failure.TermID != "one-too-many" {
			t.Fatalf("last frame = %#v, want an error for the refused pane", last)
		}
		// The wording is what an operator sees in the pane and what
		// docs/OPERATIONS.md tells them to look for.
		if failure.Message != fmt.Sprintf("terminal limit reached (%d)", MaxTerminals) {
			t.Fatalf("refusal reads %q", failure.Message)
		}
		if len(ptys) != MaxTerminals {
			t.Fatalf("%d ptys were spawned for %d terminals", len(ptys), MaxTerminals)
		}
	})
}

// TestMultiplexerAbsent covers the host that simply does not have one. Installing
// it is the host owner's decision, so the agent's whole job here is to be clear.
func TestMultiplexerAbsent(t *testing.T) {
	noMux := func(string) (string, bool) { return "", false }

	// openOn drives one open and returns what the browser was sent, plus whether a
	// PTY was ever asked for.
	openOn := func(t *testing.T, which func(string) (string, bool), target protocol.TerminalTarget) ([]protocol.TerminalServerFrame, bool) {
		t.Helper()
		h := &harness{pty: newFakePty()}
		spawned := false
		h.manager = NewManager(Options{
			Which: which,
			Send: func(frame protocol.TerminalServerFrame) {
				h.mu.Lock()
				h.frames = append(h.frames, frame)
				h.mu.Unlock()
			},
			Spawn: func(Spec) (Process, error) { spawned = true; return h.pty, nil },
		})
		h.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t1", Target: target})
		t.Cleanup(func() { h.pty.die(nil) })
		return h.sent(), spawned
	}

	errorFrame := func(t *testing.T, frames []protocol.TerminalServerFrame) *protocol.TerminalError {
		t.Helper()
		for _, frame := range frames {
			if failure, ok := frame.(*protocol.TerminalError); ok {
				return failure
			}
		}
		return nil
	}

	t.Run("[TC-PDTERM-029] a session is refused in a sentence, not in a Go error", func(t *testing.T) {
		name := "main"
		frames, spawned := openOn(t, noMux, sessionTarget(&name))

		failure := errorFrame(t, frames)
		if failure == nil {
			t.Fatal("no error frame; the browser would wait forever")
		}
		if failure.Message != MissingMultiplexerMessage {
			t.Fatalf("message = %q", failure.Message)
		}
		// What used to reach the screen. A person cannot see this agent's $PATH, so
		// naming it told them nothing they could act on.
		if strings.Contains(failure.Message, "$PATH") || strings.Contains(failure.Message, "exec:") {
			t.Fatalf("the raw exec error is back: %q", failure.Message)
		}
		// And the alternative is named, because there IS one.
		if !strings.Contains(failure.Message, "shell") {
			t.Fatalf("the refusal does not mention the shell option: %q", failure.Message)
		}
		if spawned {
			t.Fatal("a PTY was started for a target that cannot work")
		}
	})

	t.Run("[TC-PDTERM-029] a shell still opens on the same host", func(t *testing.T) {
		// The point of refusing precisely: a host with no multiplexer is not a host
		// with no terminal.
		frames, spawned := openOn(t, noMux, shellTarget())

		if failure := errorFrame(t, frames); failure != nil {
			t.Fatalf("shell refused: %q", failure.Message)
		}
		if !spawned {
			t.Fatal("no PTY was started for a shell target")
		}
	})

	t.Run("[TC-PDTERM-029] an installed multiplexer is not refused", func(t *testing.T) {
		// The control. Without it this file would pass just as well against code
		// that refused every session open.
		name := "main"
		frames, spawned := openOn(t, muxInstalled, sessionTarget(&name))

		if failure := errorFrame(t, frames); failure != nil {
			t.Fatalf("session refused on a host that has one: %q", failure.Message)
		}
		if !spawned {
			t.Fatal("no PTY was started for a session target")
		}
	})
}

// TestSendLockWaitIsReported is the guard on the instrumentation itself.
//
// ⚠ IT EXISTS BECAUSE THE MEASUREMENT IS THE DELIVERABLE. This round added timing
// to the send path after three rounds of "the terminals on that host are slow"
// that could not be attributed to anything, because nothing on the path was
// timed. A silent timer is worth exactly as much as no timer, and the way a timer
// goes silent is a threshold nobody ever reaches or a field nobody ever fills —
// neither of which shows up as a failure anywhere. So the warning is asserted the
// same way behaviour is: revert `emit` to a plain Lock/Unlock and this fails.
func TestSendLockWaitIsReported(t *testing.T) {
	var mu sync.Mutex
	var lines []string
	logger := log.New(log.Options{
		Level: log.LevelDebug,
		Sink: func(line string) {
			mu.Lock()
			lines = append(lines, line)
			mu.Unlock()
		},
	})

	held := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once

	manager := NewManager(Options{
		Which:  muxInstalled,
		Logger: logger,
		// The first frame parks inside the lock; every later one passes straight
		// through. That is the real shape of the failure being hunted — one producer
		// holding the wire while the other panes queue behind it.
		Send: func(protocol.TerminalServerFrame) {
			first := false
			once.Do(func() { first = true })
			if first {
				close(held)
				<-release
			}
		},
	})

	frame := func(id string) protocol.TerminalServerFrame {
		return &protocol.TerminalOutput{Type: protocol.TermOutput, TermID: id, Data: "x"}
	}

	go manager.emit(frame("holder"))
	<-held

	queued := make(chan struct{})
	done := make(chan struct{})
	go func() {
		close(queued)
		manager.emit(frame("waiter"))
		close(done)
	}()
	<-queued

	// Twice the threshold, so the waiter is over it even if its goroutine takes an
	// implausibly long time to reach the Lock. A tighter margin would make this
	// spec flaky on a loaded machine, and a flaky spec gets deleted.
	time.Sleep(2 * SlowLockWait)
	close(release)
	<-done

	mu.Lock()
	defer mu.Unlock()
	for _, line := range lines {
		if strings.Contains(line, "waited for the send lock") {
			return
		}
	}
	t.Fatalf("a pane queued for more than %v behind another and nothing said so; lines=%q", SlowLockWait, lines)
}

func TestManagerTmuxVersionGate(t *testing.T) {
	type run struct {
		tmux  *fakeTmux
		mu    sync.Mutex // guards specs and order: tmux calls arrive from goroutines the manager starts
		specs []Spec
		order []string
	}
	// snapshot copies what the callbacks recorded; read through it, never the fields.
	snapshot := func(r *run) ([]Spec, []string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		return slices.Clone(r.specs), slices.Clone(r.order)
	}
	// await polls under the lock until the recorded calls satisfy ready.
	await := func(t *testing.T, r *run, what string, ready func(specs []Spec, order []string) bool) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for {
			specs, order := snapshot(r)
			if ready(specs, order) {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s; specs=%+v order=%q", what, specs, order)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	open := func(t *testing.T, version string, pinFails bool, targets ...protocol.TerminalTarget) *run {
		t.Helper()
		r := &run{}
		r.tmux = &fakeTmux{answer: func(line string) (string, error) {
			switch {
			case line == "-V":
				return version, nil
			case strings.HasPrefix(line, "display-message -p -t =main: #{session_id}"):
				return "$4\n", nil
			case strings.HasPrefix(line, "list-windows -t $5 "):
				return "", errors.New("can't find session: $5")
			case strings.HasPrefix(line, "list-windows -t $4 -F #{window_id} #{window_width}"):
				return "@9 100 30 \n100 30 off\n", nil
			case strings.HasPrefix(line, "display-message -p -t @9"):
				return "@9\n", nil
			case strings.Contains(line, "resize-window") && pinFails:
				return "", errors.New("unknown command: resize-window")
			}
			return "", nil
		}}
		manager := NewManager(Options{
			Which: muxInstalled,
			Tmux: func(args ...string) (string, error) {
				r.mu.Lock()
				r.order = append(r.order, strings.Join(args, " "))
				r.mu.Unlock()
				return r.tmux.run(args...)
			},
			Spawn: func(spec Spec) (Process, error) {
				r.mu.Lock()
				r.specs = append(r.specs, spec)
				r.order = append(r.order, "SPAWN")
				r.mu.Unlock()
				return newFakePty(), nil
			},
		})
		t.Cleanup(manager.CloseAll)
		if len(targets) == 0 {
			main := "main"
			targets = []protocol.TerminalTarget{sessionTarget(&main), sessionTarget(&main)}
		}
		for i, target := range targets {
			manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: string(rune('a' + i)), Target: target})
		}
		want := len(targets)
		await(t, r, "every open to spawn its client", func(specs []Spec, _ []string) bool { return len(specs) >= want })
		return r
	}
	args := func(spec Spec) string { return strings.Join(spec.Args, " ") }

	t.Run("[TC-PDAGENT-168] tmux before 2.9 keeps the window following its largest client", func(t *testing.T) {
		r := open(t, "tmux 2.8\n", false)
		specs, _ := snapshot(r)
		if len(specs) != 2 || args(specs[0]) != "attach-session -t $4 ; set-window-option -t $4: window-size largest" {
			t.Fatalf("spawned %+v", specs)
		}
		if r.tmux.count("list-windows") != 0 || slices.ContainsFunc(r.tmux.recorded(), func(line string) bool { return strings.Contains(line, "resize-window") }) {
			t.Fatalf("an old tmux was pinned: %q", r.tmux.recorded())
		}
	})
	t.Run("[TC-PDAGENT-168] tmux 2.9 and later pins the windows before the client attaches", func(t *testing.T) {
		r := open(t, "tmux 3.4\n", false)
		const pin = "set-option -w -t @9 @pdmux-window-size inherit ; resize-window -t @9 -x 100 -y 30"
		await(t, r, "the window to be pinned", func(_ []Spec, order []string) bool { return slices.Contains(order, pin) })
		specs, order := snapshot(r)
		if len(specs) != 2 || args(specs[0]) != "attach-session -t $4" {
			t.Fatalf("spawned %+v", specs)
		}
		pinned := slices.Index(order, pin)
		if pinned < 0 || pinned > slices.Index(order, "SPAWN") {
			t.Fatalf("the window was not pinned before the first client: %q", order)
		}
	})
	t.Run("[TC-PDAGENT-168] a tmux whose resize-window fails is sized as before from then on", func(t *testing.T) {
		r := open(t, "tmux 3.4\n", true)
		await(t, r, "the failed pin to be tried", func(_ []Spec, order []string) bool {
			return slices.ContainsFunc(order, func(line string) bool { return strings.Contains(line, "resize-window") })
		})
		specs, _ := snapshot(r)
		for _, spec := range specs {
			if !strings.HasSuffix(args(spec), "window-size largest") {
				t.Fatalf("spawned %+v after resize-window failed", specs)
			}
		}
		if got := r.tmux.count("list-windows -t $4 -F #{window_id} #{window_width}"); got != 1 {
			t.Fatalf("tried to pin %d times", got)
		}
	})
	t.Run("[TC-PDAGENT-168] a session that is gone does not turn size owners off", func(t *testing.T) {
		gone, main := "$5", "main"
		stale := sessionTarget(nil)
		stale.TmuxID = &gone
		r := open(t, "tmux 3.4\n", false, stale, sessionTarget(&main))
		specs, _ := snapshot(r)
		if len(specs) != 2 || args(specs[1]) != "attach-session -t $4" {
			t.Fatalf("spawned %+v after a stale session id", specs)
		}
	})
}
