package agent

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func streamed(id, script string, stream bool, args ...string) protocol.AgentExec {
	command := protocol.NewAgentExec()
	command.CommandID = id
	command.Command = "sh"
	command.Args = append([]string{"-c", script, "pdmux-test"}, args...)
	command.TimeoutMs = 20_000
	if stream {
		command.Stream = &stream
	}
	return command
}

// liveOf is the output frames of one command in the order they came, and whether one came
// after its result.
func liveOf(h *harness, id string) (frames []protocol.ExecOutput, result *protocol.ExecResult, late bool) {
	for _, frame := range h.session.sent() {
		switch f := frame.(type) {
		case *protocol.ExecOutputFrame:
			if f.Output.CommandID == id {
				frames = append(frames, f.Output)
				late = late || result != nil
			}
		case *protocol.ExecResultFrame:
			if f.Result.CommandID == id {
				result = &f.Result
			}
		}
	}
	return frames, result, late
}

func TestLiveOutputOfACommand(t *testing.T) {
	h := start(t, nil)
	h.welcome(nil)
	waitUntil(t, "the welcome to be adopted", func() bool { return h.agent.HostID() == testHostID })
	const talks, silent, unasked, flood = "00000000-0000-4000-8000-000000000525", "00000000-0000-4000-8000-000000000526", "00000000-0000-4000-8000-000000000527", "00000000-0000-4000-8000-000000000528"
	const script = `echo one; echo warn >&2; sleep 1.3; echo zwei…; sleep 1.3; echo three; exit 3`
	// Twenty writes a second: frames go by the second, not by the write.
	const busy = `i=0; while [ $i -lt 50 ]; do echo line $i; i=$((i+1)); sleep 0.05; done`
	begun := time.Now()
	h.session.send(&protocol.ExecFrame{Exec: streamed(talks, script, true)})
	h.session.send(&protocol.ExecFrame{Exec: streamed(silent, `echo one; sleep 2.6`, true)})
	h.session.send(&protocol.ExecFrame{Exec: streamed(unasked, script, false)})
	h.session.send(&protocol.ExecFrame{Exec: streamed(flood, busy, true)})
	waitUntil(t, "the four results", func() bool { return len(framesOf[*protocol.ExecResultFrame](h)) == 4 })
	seconds := int(time.Since(begun)/time.Second) + 1

	t.Run("[TC-PDAGENT-525] an agent says it has live output", func(t *testing.T) {
		if !framesOf[*protocol.HelloFrame](h)[0].Hello.Commands.ExecOutput {
			t.Fatal("hello.commands.execOutput is false")
		}
	})

	t.Run("[TC-PDAGENT-525] what is new comes while the command runs, and none of it after the result", func(t *testing.T) {
		frames, result, late := liveOf(h, talks)
		if len(frames) < 2 || late {
			t.Fatalf("%d frames, one after the result: %v", len(frames), late)
		}
		var stdout, stderr string
		for i, frame := range frames {
			if frame.Seq != i || frame.StdoutCut || frame.StderrCut || frame.Stdout+frame.Stderr == "" {
				t.Errorf("frame %d: %+v", i, frame)
			}
			stdout, stderr = stdout+frame.Stdout, stderr+frame.Stderr
		}
		if !strings.HasPrefix(result.Stdout, stdout) || !strings.HasPrefix(stdout, "one\nzwei…\n") || stderr != "warn\n" {
			t.Errorf("stdout %q, stderr %q", stdout, stderr)
		}
	})

	t.Run("[TC-PDAGENT-525] a command that prints nothing new sends nothing new", func(t *testing.T) {
		if frames, _, _ := liveOf(h, silent); len(frames) != 1 || frames[0].Stdout != "one\n" {
			t.Fatalf("frames %+v", frames)
		}
	})

	t.Run("[TC-PDAGENT-525] one frame a second at most, however often the command writes", func(t *testing.T) {
		frames, _, _ := liveOf(h, flood)
		if len(frames) < 2 || len(frames) > seconds {
			t.Fatalf("%d frames in %d s", len(frames), seconds)
		}
	})

	t.Run("[TC-PDAGENT-525] a command nobody asked to follow sends none, and both results are the same", func(t *testing.T) {
		frames, plain, _ := liveOf(h, unasked)
		if len(frames) != 0 {
			t.Fatalf("frames %+v", frames)
		}
		_, followed, _ := liveOf(h, talks)
		want := *plain
		want.CommandID = followed.CommandID
		if want != *followed || followed.ExitCode != 3 || followed.Stdout != "one\nzwei…\nthree\n" || followed.Stderr != "warn\n" {
			t.Errorf("followed %+v, plain %+v", *followed, *plain)
		}
	})
}

func TestLiveOutputIsBounded(t *testing.T) {
	// collect is a live output whose frames are kept here; each push is one second.
	collect := func() (*liveOutput, *[]protocol.ExecOutput) {
		var sent []protocol.ExecOutput
		return newLiveOutput("id", func(output protocol.ExecOutput) bool { sent = append(sent, output); return true }), &sent
	}

	t.Run("[TC-PDAGENT-526] the newest 64,000 bytes stay, and the frame says the start is gone", func(t *testing.T) {
		live, sent := collect()
		out := liveWriter{live, &live.stdout}
		_, _ = out.Write([]byte("the very start"))
		for range 5 {
			_, _ = out.Write(bytes.Repeat([]byte("x"), 30_000))
		}
		_, _ = out.Write([]byte("the end"))
		_, _ = liveWriter{live, &live.stderr}.Write([]byte("whole"))
		if held := len(live.stdout.held); held > 2*liveOutputMax {
			t.Fatalf("%d bytes held", held)
		}
		live.push()
		got := (*sent)[0]
		if len(got.Stdout) != liveOutputMax || !strings.HasSuffix(got.Stdout, "xthe end") || !got.StdoutCut {
			t.Fatalf("%d bytes, cut %v", len(got.Stdout), got.StdoutCut)
		}
		if got.Stderr != "whole" || got.StderrCut {
			t.Fatalf("the other stream: %q, cut %v", got.Stderr, got.StderrCut)
		}
		// Said once: what follows follows.
		_, _ = out.Write([]byte("more"))
		live.push()
		if next := (*sent)[1]; next.Stdout != "more" || next.StdoutCut {
			t.Fatalf("next %+v", next)
		}
	})

	t.Run("[TC-PDAGENT-526] the cut never falls inside a character", func(t *testing.T) {
		// Each offset puts the cap at another byte of a four-byte character.
		for lead := range 4 {
			live, sent := collect()
			_, _ = liveWriter{live, &live.stdout}.Write([]byte(strings.Repeat("a", lead) + strings.Repeat("😀", 20_000) + "z"))
			live.push()
			got := (*sent)[0]
			if !utf8.ValidString(got.Stdout) || !strings.HasPrefix(got.Stdout, "😀") || !strings.HasSuffix(got.Stdout, "😀z") || !got.StdoutCut || len(got.Stdout) < liveOutputMax-3 {
				t.Fatalf("lead %d: %d bytes, valid %v, starts %q", lead, len(got.Stdout), utf8.ValidString(got.Stdout), got.Stdout[:8])
			}
		}
	})

	t.Run("[TC-PDAGENT-526] a character that arrives in two reads goes in one frame", func(t *testing.T) {
		live, sent := collect()
		out := liveWriter{live, &live.stdout}
		smile := []byte("😀")
		_, _ = out.Write(append([]byte("a"), smile[:2]...))
		live.push()
		live.push() // nothing but half a character: no frame
		_, _ = out.Write(append(append([]byte{}, smile[2:]...), 'b'))
		live.push()
		if len(*sent) != 2 || (*sent)[0].Stdout != "a" || (*sent)[1].Stdout != "😀b" || (*sent)[1].Seq != 1 {
			t.Fatalf("sent %+v", *sent)
		}
	})

	t.Run("[TC-PDAGENT-526] bytes that are no text are not held back or eaten", func(t *testing.T) {
		live, sent := collect()
		_, _ = liveWriter{live, &live.stdout}.Write(bytes.Repeat([]byte{0x80}, liveOutputMax+10))
		live.push()
		if got := (*sent)[0].Stdout; len(got) < liveOutputMax-3 {
			t.Fatalf("%d bytes left", len(got))
		}
	})
}

func TestLiveOutputGivesWay(t *testing.T) {
	t.Run("[TC-PDAGENT-527] a send that hangs holds up neither the command nor what it prints next", func(t *testing.T) {
		entered, release := make(chan struct{}, 8), make(chan struct{})
		var mu sync.Mutex
		var sent []protocol.ExecOutput
		live := newLiveOutput("id", func(output protocol.ExecOutput) bool {
			entered <- struct{}{}
			<-release
			mu.Lock()
			defer mu.Unlock()
			sent = append(sent, output)
			return len(sent) > 1 // the first one is lost
		})
		out := liveWriter{live, &live.stdout}
		_, _ = out.Write([]byte("first "))
		go live.push()
		<-entered
		wrote := make(chan struct{})
		go func() { defer close(wrote); _, _ = out.Write(bytes.Repeat([]byte("y"), 3*liveOutputMax)) }()
		select {
		case <-wrote:
		case <-time.After(waitFor):
			t.Fatal("the command waited for the socket")
		}
		close(release)
		live.push()
		mu.Lock()
		defer mu.Unlock()
		// The lost frame's text went with everything older than the cap, and the next says so.
		if last := sent[len(sent)-1]; last.Seq != 0 || !last.StdoutCut || len(last.Stdout) != liveOutputMax {
			t.Fatalf("after the lost frame: seq %d, cut %v, %d bytes", last.Seq, last.StdoutCut, len(last.Stdout))
		}
	})

	t.Run("[TC-PDAGENT-527] text a lost frame carried goes with the next one when it still fits", func(t *testing.T) {
		up := false
		var sent []protocol.ExecOutput
		live := newLiveOutput("id", func(output protocol.ExecOutput) bool {
			if up {
				sent = append(sent, output)
			}
			return up
		})
		out := liveWriter{live, &live.stderr}
		_, _ = out.Write([]byte("one "))
		live.push()
		_, _ = out.Write([]byte("two"))
		up = true
		live.push()
		if len(sent) != 1 || sent[0].Stderr != "one two" || sent[0].StderrCut || sent[0].Seq != 0 {
			t.Fatalf("sent %+v", sent)
		}
	})

	t.Run("[TC-PDAGENT-527] finish waits for the frame being sent and lets none follow", func(t *testing.T) {
		entered, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
		count := 0
		live := newLiveOutput("id", func(protocol.ExecOutput) bool { count++; close(entered); <-release; return true })
		out := liveWriter{live, &live.stdout}
		_, _ = out.Write([]byte("x"))
		go live.push()
		<-entered
		go func() { live.finish(); close(finished) }()
		select {
		case <-finished:
			t.Fatal("finish returned while a frame was on its way")
		case <-time.After(50 * time.Millisecond):
		}
		close(release)
		<-finished
		_, _ = out.Write([]byte("y"))
		live.push()
		if count != 1 {
			t.Fatalf("%d frames", count)
		}
	})

	t.Run("[TC-PDAGENT-527] a command whose connection goes still ends on time, and its result comes after the next welcome", func(t *testing.T) {
		h := start(t, nil)
		h.welcome(nil)
		waitUntil(t, "the welcome to be adopted", func() bool { return h.agent.HostID() == testHostID })
		ended := filepath.Join(t.TempDir(), "ended")
		const id = "00000000-0000-4000-8000-000000000529"
		// Fills many pipes' worth while nobody is connected.
		script := `echo begin; sleep 1.5; i=0; while [ $i -lt 3000 ]; do echo "line $i ........................................................"; i=$((i+1)); done; touch "$1"; echo end`
		h.session.send(&protocol.ExecFrame{Exec: streamed(id, script, true, ended)})
		waitUntil(t, "the first output", func() bool { frames, _, _ := liveOf(h, id); return len(frames) == 1 })
		down := make(chan struct{})
		var back sync.Once
		up := func() { back.Do(func() { h.gate.Store(nil); close(down) }) }
		h.gate.Store(&down)
		t.Cleanup(up)
		h.session.conn.CloseNow()
		waitUntil(t, "the command to end with nobody connected", func() bool { _, err := os.Stat(ended); return err == nil })
		waitUntil(t, "the result to be held", func() bool { return h.agent.execHeld.count() == 1 })
		up()
		select {
		case h.session = <-h.accepted:
		case <-time.After(waitFor):
			t.Fatal("the agent never dialled again")
		}
		h.welcome(nil)
		waitUntil(t, "the held result", func() bool { _, result, _ := liveOf(h, id); return result != nil })
		frames, result, late := liveOf(h, id)
		if late || len(frames) != 0 {
			t.Errorf("%d output frames on the new connection, after the result: %v", len(frames), late)
		}
		if !strings.HasPrefix(result.Stdout, "begin\n") || !strings.HasSuffix(result.Stdout, "\nend\n") || !result.Truncated || result.ExitCode != 0 {
			t.Errorf("result: exit %d, truncated %v, %d bytes", result.ExitCode, result.Truncated, len(result.Stdout))
		}
	})
}
