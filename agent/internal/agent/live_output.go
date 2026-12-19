package agent

// What a running command prints, sent while it runs.
//
// ⚠ TO LOOK AT, NEVER THE RECORD. The result carries the output as it always did, byte for
// byte; this is a copy taken on the way. So everything here gives way: text is dropped rather
// than held without bound, a frame that cannot be sent waits for the next second, and the
// command's own writes never wait for the socket.

import (
	"sync"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// liveOutputEvery is how often new output is sent: one frame a second at most. A person
// follows a log at that pace, and a build printing thousands of lines costs the socket one
// frame rather than thousands.
const liveOutputEvery = time.Second

// liveOutputMax is the most bytes of one stream a frame carries, and all that is kept of it
// between two frames.
const liveOutputMax = protocol.ExecOutputMax

// liveStream is the newest output of one stream that has not been sent.
type liveStream struct {
	held []byte
	// cut says text before held was dropped since the last frame that was sent.
	cut bool
}

// add takes what the command wrote. It trims only past twice the cap, which keeps the copying
// amortised for a command that prints faster than anybody reads.
func (s *liveStream) add(p []byte) {
	s.held = append(s.held, p...)
	if len(s.held) > 2*liveOutputMax {
		s.trim()
	}
}

// trim holds the stream to the cap. The cut can fall inside a character; its remaining pieces
// go too. At most three, so a stream that is not text is not eaten byte by byte.
func (s *liveStream) trim() {
	over := len(s.held) - liveOutputMax
	if over <= 0 {
		return
	}
	for i := 0; i < utf8.UTFMax-1 && over < len(s.held) && !utf8.RuneStart(s.held[over]); i++ {
		over++
	}
	s.held = append(s.held[:0], s.held[over:]...)
	s.cut = true
}

// take returns the text to send and keeps the start of a character whose rest has not been
// written yet: one character can arrive in two reads.
func (s *liveStream) take() (text string, cut bool) {
	s.trim()
	whole := len(s.held)
	for i := whole - 1; i >= 0 && i >= whole-utf8.UTFMax; i-- {
		if utf8.RuneStart(s.held[i]) {
			if !utf8.FullRune(s.held[i:]) {
				whole = i
			}
			break
		}
	}
	text, cut = string(s.held[:whole]), s.cut
	s.held = append(s.held[:0], s.held[whole:]...)
	if text != "" {
		s.cut = false
	}
	return text, cut && text != ""
}

// putBack returns text that was not sent ahead of what came since.
func (s *liveStream) putBack(text string, cut bool) {
	s.held = append([]byte(text), s.held...)
	s.cut = s.cut || cut
	s.trim()
}

// liveWriter is where one stream of the command is copied to.
type liveWriter struct {
	live   *liveOutput
	stream *liveStream
}

func (w liveWriter) Write(p []byte) (int, error) {
	w.live.mu.Lock()
	defer w.live.mu.Unlock()
	w.stream.add(p)
	return len(p), nil
}

// liveOutput sends one command's output while it runs.
type liveOutput struct {
	commandID string
	send      func(protocol.ExecOutput) bool

	// mu guards the streams and is held for a copy, never for a send: the command writes
	// through it.
	mu             sync.Mutex
	stdout, stderr liveStream

	// sending is held over a send, so finish returns only once no frame is on its way.
	sending sync.Mutex
	seq     int
	done    bool
	stop    chan struct{}
}

func newLiveOutput(commandID string, send func(protocol.ExecOutput) bool) *liveOutput {
	return &liveOutput{commandID: commandID, send: send, stop: make(chan struct{})}
}

// run sends what is new, every interval, until finish.
func (l *liveOutput) run(every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-l.stop:
			return
		case <-ticker.C:
			l.push()
		}
	}
}

// push sends one frame when there is something new. What could not be sent is kept, up to the
// cap, and goes with the next one.
func (l *liveOutput) push() {
	l.sending.Lock()
	defer l.sending.Unlock()
	if l.done {
		return
	}
	output := protocol.NewExecOutput()
	output.CommandID = l.commandID
	output.Seq = l.seq
	l.mu.Lock()
	output.Stdout, output.StdoutCut = l.stdout.take()
	output.Stderr, output.StderrCut = l.stderr.take()
	l.mu.Unlock()
	if output.Stdout == "" && output.Stderr == "" {
		return
	}
	if l.send(output) {
		l.seq++
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.stdout.putBack(output.Stdout, output.StdoutCut)
	l.stderr.putBack(output.Stderr, output.StderrCut)
}

// finish ends it: no frame is sent once it returns, so none follows the command's result.
//
// It waits for a frame that is being written. That costs the result nothing: it goes to the
// same socket, behind that frame, and client.Send gives up on both after its write timeout.
func (l *liveOutput) finish() {
	close(l.stop)
	l.sending.Lock()
	defer l.sending.Unlock()
	l.done = true
}

// startLiveOutput follows one command for a caller that asked to see its output.
func (a *Agent) startLiveOutput(commandID string) *liveOutput {
	live := newLiveOutput(commandID, func(output protocol.ExecOutput) bool {
		return a.client.Send(&protocol.ExecOutputFrame{Output: output})
	})
	go live.run(liveOutputEvery)
	return live
}
