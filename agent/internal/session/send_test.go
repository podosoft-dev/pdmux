//go:build !windows

package session_test

import (
	"strings"
	"sync"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// sendProcess is a terminal whose foreground process group the test sets, and
// whose next write can be held, so a `send` can be left waiting in the queue
// while the session changes under it.
type sendProcess struct {
	mu     sync.Mutex
	pgid   int
	reads  int
	hold   chan struct{}
	writes []string
	output chan []byte
	exit   chan *int
	once   sync.Once
}

func newSendProcess() *sendProcess {
	return &sendProcess{pgid: 4300, output: make(chan []byte, 8), exit: make(chan *int, 1)}
}

func (p *sendProcess) Pid() *int {
	pid := session.NoProcess
	return &pid
}

func (p *sendProcess) Write(data string) error {
	p.mu.Lock()
	hold := p.hold
	p.hold = nil
	p.mu.Unlock()
	if hold != nil {
		<-hold
	}
	p.mu.Lock()
	p.writes = append(p.writes, data)
	p.mu.Unlock()
	return nil
}

func (p *sendProcess) Resize(int, int) error { return nil }
func (p *sendProcess) Output() <-chan []byte { return p.output }
func (p *sendProcess) Exit() <-chan *int     { return p.exit }

func (p *sendProcess) Kill() {
	p.once.Do(func() {
		code := 0
		p.exit <- &code
		close(p.output)
	})
}

func (p *sendProcess) ForegroundPgid() (int, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.reads++
	return p.pgid, true
}

func (p *sendProcess) set(apply func(*sendProcess)) {
	p.mu.Lock()
	defer p.mu.Unlock()
	apply(p)
}

func (p *sendProcess) written() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.writes...)
}

func (p *sendProcess) pgidReads() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.reads
}

// blindProcess cannot say who reads its input, as ConPTY cannot.
type blindProcess struct{ session.Process }

func openSend(t *testing.T, process session.Process) (*session.Engine, *session.View, string) {
	t.Helper()
	engine := session.NewEngine(func(int, int, string) (session.Process, error) { return process, nil })
	t.Cleanup(engine.Close)
	view, info, err := engine.Open(session.Request{Action: "create", Name: "send", Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(view.Close)
	return engine, view, info.ID
}

func refusedWith(t *testing.T, err error, code string) {
	t.Helper()
	if err == nil || err.Error() != code {
		t.Fatalf("want %s, got %v", code, err)
	}
}

func TestSendGuard(t *testing.T) {
	t.Run("[TC-PDTERM-259] no process on this machine can have the number of a fake: send", func(t *testing.T) {
		// 4194304 is Linux's PID_MAX_LIMIT: every real number is below it.
		if pid := *newSendProcess().Pid(); pid < 4194304 {
			t.Fatalf("the fake's number %d can belong to a real process", pid)
		}
	})

	t.Run("[TC-PDAUTO-013] send writes only while the session is what the caller judged", func(t *testing.T) {
		process := newSendProcess()
		engine, view, id := openSend(t, process)
		judged := activityOf(t, engine, id)
		guard := func() *session.SendGuard {
			return &session.SendGuard{Paste: true, Pgid: 4300, InputSeq: judged.InputSeq}
		}

		info, err := engine.Send(id, "hello", guard())
		if err != nil {
			t.Fatal(err)
		}
		if got := process.written(); len(got) != 1 || got[0] != "hello" {
			t.Fatalf("written %q", got)
		}
		if info.Activity == nil || info.Activity.InputSeq != judged.InputSeq {
			t.Fatalf("automated input moved the person's input counter: %+v", info.Activity)
		}

		wrong := guard()
		wrong.Pgid = *process.Pid()
		_, err = engine.Send(id, "to the shell", wrong)
		refusedWith(t, err, "SEND_FOREGROUND_CHANGED")
		unknown := guard()
		unknown.Pgid = 0
		_, err = engine.Send(id, "unjudged", unknown)
		refusedWith(t, err, "SEND_FOREGROUND_UNKNOWN")

		process.output <- []byte("tick")
		eventually(t, func() bool { return activityOf(t, engine, id).OutputSeq != judged.OutputSeq })
		stale := guard()
		stale.OutputSeq = &judged.OutputSeq
		_, err = engine.Send(id, "after the screen moved", stale)
		refusedWith(t, err, "SEND_OUTPUT_CHANGED")

		if err := view.Apply(session.Request{Action: "input", Data: "x"}); err != nil {
			t.Fatal(err)
		}
		_, err = engine.Send(id, "over a person", guard())
		refusedWith(t, err, "SEND_INPUT_CHANGED")

		if err := view.Apply(session.Request{Action: "input", Data: "\x1b[200~half a paste"}); err != nil {
			t.Fatal(err)
		}
		mid := guard()
		mid.InputSeq = activityOf(t, engine, id).InputSeq
		_, err = engine.Send(id, "inside their paste", mid)
		refusedWith(t, err, "SEND_PASTE_IN_PROGRESS")

		for _, text := range process.written() {
			if text != "hello" && text != "x" && text != "\x1b[200~half a paste" {
				t.Fatalf("a refused send reached the program: %q", text)
			}
		}
		_, err = engine.Send("missing", "hello", guard())
		refusedWith(t, err, "SESSION_NOT_FOUND")
	})

	t.Run("[TC-PDAUTO-013] a terminal that cannot name its foreground takes no automated input", func(t *testing.T) {
		engine, _, id := openSend(t, blindProcess{newSendProcess()})
		_, err := engine.Send(id, "hello", &session.SendGuard{Paste: true, Pgid: 4300})
		refusedWith(t, err, "SEND_FOREGROUND_UNKNOWN")
	})

	t.Run("[TC-PDAUTO-013] the writer checks again just before writing", func(t *testing.T) {
		process := newSendProcess()
		engine, view, id := openSend(t, process)

		// A keystroke the program has not read yet holds the writer, so the send
		// waits in the queue behind it.
		queued := func(guard *session.SendGuard, change func()) error {
			reads := process.pgidReads()
			result := make(chan error, 1)
			go func() {
				_, err := engine.Send(id, "the prompt", guard)
				result <- err
			}()
			// Its first check read the foreground: it is queued now.
			eventually(t, func() bool { return process.pgidReads() > reads })
			change()
			return <-result
		}

		hold := make(chan struct{})
		process.set(func(p *sendProcess) { p.hold = hold })
		if err := view.Apply(session.Request{Action: "input", Data: "a"}); err != nil {
			t.Fatal(err)
		}
		judged := activityOf(t, engine, id)
		// The CLI exits while the prompt waits: the shell would run it.
		err := queued(&session.SendGuard{Paste: true, Pgid: 4300, InputSeq: judged.InputSeq}, func() {
			process.set(func(p *sendProcess) { p.pgid = *p.Pid() })
			close(hold)
		})
		refusedWith(t, err, "SEND_FOREGROUND_CHANGED")

		process.set(func(p *sendProcess) { p.pgid = 4300 })
		hold = make(chan struct{})
		process.set(func(p *sendProcess) { p.hold = hold })
		if err := view.Apply(session.Request{Action: "input", Data: "b"}); err != nil {
			t.Fatal(err)
		}
		judged = activityOf(t, engine, id)
		// A person types while the prompt waits: the person wins.
		err = queued(&session.SendGuard{Paste: true, Pgid: 4300, InputSeq: judged.InputSeq}, func() {
			if err := view.Apply(session.Request{Action: "input", Data: "c"}); err != nil {
				t.Error(err)
			}
			close(hold)
		})
		refusedWith(t, err, "SEND_INPUT_CHANGED")

		eventually(t, func() bool { return len(process.written()) == 3 })
		if got := strings.Join(process.written(), "|"); got != "a|b|c" {
			t.Fatalf("written %q", got)
		}
	})
}

func TestSendText(t *testing.T) {
	t.Run("[TC-PDAUTO-014] a paste is marked only when the program asked for it", func(t *testing.T) {
		process := newSendProcess()
		engine, _, id := openSend(t, process)
		send := func(text string, paste bool) error {
			_, err := engine.Send(id, text, &session.SendGuard{Paste: paste, Pgid: 4300, InputSeq: activityOf(t, engine, id).InputSeq})
			return err
		}
		last := func() string {
			written := process.written()
			if len(written) == 0 {
				return ""
			}
			return written[len(written)-1]
		}

		process.output <- []byte("\x1b[?2004h")
		eventually(t, func() bool { return activityOf(t, engine, id).BracketedPaste })
		if err := send("line one\nline two", true); err != nil {
			t.Fatal(err)
		}
		if got := last(); got != "\x1b[200~line one\rline two\x1b[201~" {
			t.Fatalf("marked paste %q", got)
		}

		process.output <- []byte("\x1b[?2004l")
		eventually(t, func() bool { return !activityOf(t, engine, id).BracketedPaste })
		refusedWith(t, send("line one\nline two", true), "SEND_MULTILINE_UNMARKED")
		if err := send("one line", true); err != nil {
			t.Fatal(err)
		}
		if got := last(); got != "one line" {
			t.Fatalf("unmarked paste %q", got)
		}

		if err := send("\r", false); err != nil {
			t.Fatal(err)
		}
		if got := last(); got != "\r" {
			t.Fatalf("enter %q", got)
		}
		refusedWith(t, send("text", false), "SEND_INVALID_KEY")
		refusedWith(t, send("x", false), "SEND_INVALID_KEY")
		refusedWith(t, send("\x1b[1;5A", false), "SEND_INVALID_KEY")
		refusedWith(t, send("\r\r", false), "SEND_INVALID_KEY")

		// [TC-PDAUTO-030] Every key a dispatch presses is one the helper writes as a
		// terminal would, the cursor keys in the form the program asked for.
		for _, name := range []string{"escape", "tab", "backtab", "space", "backspace", "ctrl-c", "1", "y", "n"} {
			if err := send(session.KeyBytes[name], false); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			if got := last(); got != session.KeyBytes[name] {
				t.Fatalf("%s wrote %q", name, got)
			}
		}
		if err := send(session.KeyBytes["down"], false); err != nil || last() != "\x1b[B" {
			t.Fatalf("down: %q %v", last(), err)
		}
		process.output <- []byte("\x1b[?1h")
		eventually(t, func() bool {
			if err := send(session.KeyBytes["down"], false); err != nil {
				t.Fatal(err)
			}
			return last() == "\x1bOB"
		})
		process.output <- []byte("\x1b[?1l")
		eventually(t, func() bool {
			if err := send(session.KeyBytes["up"], false); err != nil {
				t.Fatal(err)
			}
			return last() == "\x1b[A"
		})

		count := len(process.written())
		refusedWith(t, send("a\x1b[201~rm -rf ~\r", true), "SEND_INVALID_TEXT")
		refusedWith(t, send("nul\x00", true), "SEND_INVALID_TEXT")
		refusedWith(t, send("c1\u009b31m", true), "SEND_INVALID_TEXT")
		refusedWith(t, send("\xff", true), "SEND_INVALID_TEXT")
		refusedWith(t, send("", true), "SEND_EMPTY")
		refusedWith(t, send(strings.Repeat("a", session.MaxSendBytes+1), true), "SEND_TOO_LONG")
		if len(process.written()) != count {
			t.Fatalf("refused text reached the program: %q", process.written()[count:])
		}
		if err := send(strings.Repeat("a", session.MaxSendBytes), true); err != nil {
			t.Fatalf("the longest text was refused: %v", err)
		}
		_, err := engine.Send(id, "hello", nil)
		refusedWith(t, err, "SEND_INVALID")
	})
}
