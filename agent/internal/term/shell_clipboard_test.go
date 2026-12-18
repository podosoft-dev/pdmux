package term

import (
	"encoding/base64"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/log"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

func osc52(text string) string {
	return "\x1b]52;c;" + base64.StdEncoding.EncodeToString([]byte(text)) + "\a"
}

// shellPane is one pane on a fake pty, with what the manager sent and logged.
type shellPane struct {
	t       *testing.T
	manager *Manager
	pty     *fakePty
	frames  *frameList
	mu      sync.Mutex
	lines   []string
}

func openPane(t *testing.T, target protocol.TerminalTarget, options Options) *shellPane {
	t.Helper()
	p := &shellPane{t: t, pty: newFakePty(), frames: &frameList{}}
	options.Which, options.Send = muxInstalled, p.frames.receive
	options.Spawn = func(Spec) (Process, error) { return p.pty, nil }
	options.Logger = log.New(log.Options{Level: log.LevelDebug, Sink: func(line string) { p.mu.Lock(); p.lines = append(p.lines, line); p.mu.Unlock() }})
	p.manager = NewManager(options)
	p.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t", Target: target})
	t.Cleanup(func() { p.pty.die(nil) })
	return p
}

func (p *shellPane) input(data, source string) {
	frame := &protocol.TerminalInput{Type: protocol.TermInput, TermID: "t", Data: data}
	if source != "" {
		frame.Source = &source
	}
	p.manager.Handle(frame)
}

// end lets the program exit and waits for the last frame, so everything it wrote has been sent.
func (p *shellPane) end() (output string, copies []string, dropped int) {
	p.t.Helper()
	p.pty.die(nil)
	waitFor(p.t, 5*time.Second, "the exit", func() bool {
		p.frames.mu.Lock()
		defer p.frames.mu.Unlock()
		_, ended := p.frames.frames[len(p.frames.frames)-1].(*protocol.TerminalExit)
		return ended
	})
	p.frames.mu.Lock()
	defer p.frames.mu.Unlock()
	for _, frame := range p.frames.frames {
		switch f := frame.(type) {
		case *protocol.TerminalOutput:
			output += f.Data
			dropped += f.Dropped
		case *protocol.TerminalClipboard:
			copies = append(copies, f.Text)
		}
	}
	return output, copies, dropped
}

func TestShellClipboard(t *testing.T) {
	const text = "copied-secret \ud55c\n\U0001F389"
	t.Run("[TC-PDTERM-258][TC-PDTERM-255] a plain shell's copy goes to its pane, into no log, and the other output is unchanged", func(t *testing.T) {
		// What an agent takes out of a native session's output as well must still reach this pane's terminal.
		before := "\x1b]0;\ub41c title\a\x1b]9;a notice\x1b\\\x1b]777;notify;a;b\a\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\"
		after := "\x1b\x1b[31m\ub41c\u671d\x1b[0m\x1b]11;?\a done"
		input := before + osc52(text) + after
		for size := 1; size <= len(input); size++ {
			p := openPane(t, shellTarget(), Options{FlushInterval: time.Millisecond})
			p.input("x", "")
			for at := 0; at < len(input); at += size {
				p.pty.emit(input[at:min(at+size, len(input))])
			}
			output, copies, _ := p.end()
			if output != before+after {
				t.Fatalf("chunk size %d: output %q, want %q", size, output, before+after)
			}
			if len(copies) != 1 || copies[0] != text {
				t.Fatalf("chunk size %d: copied %q", size, copies)
			}
			p.mu.Lock()
			if all := strings.Join(p.lines, "\n"); strings.Contains(all, "copied-secret") {
				t.Fatalf("the log holds the copied text:\n%s", all)
			}
			p.mu.Unlock()
		}
	})

	t.Run("[TC-PDTERM-258] only a person's recent use of the pane counts", func(t *testing.T) {
		yes := true
		passive := shellTarget()
		passive.Passive = &yes
		for _, test := range []struct {
			name         string
			target       protocol.TerminalTarget
			data, source string
			age          time.Duration
			copies       int
		}{
			{"a key", shellTarget(), "x", "", 0, 1},
			{"a key four seconds ago", shellTarget(), "x", "", 4 * time.Second, 1},
			{"a key longer ago", shellTarget(), "x", "", session.ClipboardWindow + time.Second, 0},
			{"a released button", shellTarget(), "\x1b[<0;10;5m", "", 0, 1},
			{"nothing", shellTarget(), "", "", 0, 0},
			{"the wheel", shellTarget(), "\x1b[<64;10;5M", "wheel", 0, 0},
			{"the wheel as arrow keys", shellTarget(), "\x1b[A", "wheel", 0, 0},
			{"a pointer passing over", shellTarget(), "\x1b[<35;10;5M", "", 0, 0},
			{"the focus", shellTarget(), "\x1b[I", "", 0, 0},
			{"an answer of the terminal", shellTarget(), "\x1b[?1;2c", "", 0, 0},
			{"a pane no person sits at", passive, "x", "", 0, 0},
		} {
			p := openPane(t, test.target, Options{})
			if test.data != "" {
				p.input(test.data, test.source)
			}
			if test.age > 0 {
				used := time.Now().Add(-test.age)
				p.manager.lookup("t").usedAt.Store(&used)
			}
			p.pty.emit("a" + osc52(text) + "b")
			if output, copies, _ := p.end(); output != "ab" || len(copies) != test.copies {
				t.Fatalf("%s: output %q, copied %q, want %d", test.name, output, copies, test.copies)
			}
		}
	})

	t.Run("[TC-PDTERM-258] a copy does not wait for a screenful: it goes out by itself, and the newest wins", func(t *testing.T) {
		p := openPane(t, shellTarget(), Options{FlushInterval: 50 * time.Millisecond})
		p.input("x", "")
		p.pty.emit(osc52("first"))
		waitFor(t, 5*time.Second, "the copy", func() bool { return len(p.frames.clipboards()) == 1 })
		p.pty.emit(osc52("second"))
		p.pty.emit(osc52("third"))
		_, copies, _ := p.end()
		if copies[0] != "first" || copies[len(copies)-1] != "third" {
			t.Fatalf("copied %q", copies)
		}
	})

	t.Run("[TC-PDTERM-258] output that is dropped takes no copy with it, and a copy drops no output", func(t *testing.T) {
		p := openPane(t, shellTarget(), Options{FlushInterval: time.Hour, MaxPendingBytes: 8})
		p.input("x", "")
		p.pty.emit("first") // sent at once; the rest waits
		waitFor(t, 5*time.Second, "the first output", func() bool {
			p.frames.mu.Lock()
			defer p.frames.mu.Unlock()
			_, sent := p.frames.frames[len(p.frames.frames)-1].(*protocol.TerminalOutput)
			return sent
		})
		p.pty.emit("old bytes " + osc52(text))
		p.pty.emit("the newest output")
		p.pty.emit("\x1b]52;p;" + base64.StdEncoding.EncodeToString([]byte("primary")) + "\a")
		output, copies, dropped := p.end()
		if output != "firstthe newest output" || dropped != len("old bytes ") {
			t.Fatalf("output %q, dropped %d", output, dropped)
		}
		if len(copies) != 1 || copies[0] != text {
			t.Fatalf("copied %q", copies)
		}
	})

	t.Run("[TC-PDTERM-258] a tmux pane's output is not touched", func(t *testing.T) {
		name := "main"
		p := openPane(t, sessionTarget(&name), Options{})
		p.input("x", "")
		p.pty.emit("a" + osc52(text) + "b")
		if output, copies, _ := p.end(); output != "a"+osc52(text)+"b" || len(copies) != 0 {
			t.Fatalf("output %q, copied %q", output, copies)
		}
	})
}
