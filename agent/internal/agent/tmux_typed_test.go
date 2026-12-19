//go:build linux

package agent

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestTmuxHumanInput(t *testing.T) {
	binary, err := exec.LookPath("tmux")
	if err != nil {
		t.Skip("tmux is required for this test")
	}
	t.Setenv("TMUX", "")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pass := func(observer *activity.Observer, sessions ...protocol.MuxSession) []protocol.MuxSession {
		annotateActivity(ctx, observer, nil, sessions, nil, time.Now())
		return sessions
	}
	session := func(name, id string) protocol.MuxSession {
		return protocol.MuxSession{TmuxID: &id, Name: name}
	}

	t.Run("[TC-PDAGENT-250] a key typed into a tmux session through pdmux is a person's input on every pane of it, by keys", func(t *testing.T) {
		srv := newTypedTmux(t, binary)
		observer := activity.NewObserver(activity.Options{})
		id := srv.newSession("keys")
		if got := pass(observer, session("keys", id))[0].Activity; got == nil || got.HumanInputAt != nil {
			t.Fatalf("before any key: %+v", got)
		}
		at := time.Now().Add(-3 * time.Second)
		tmuxTyped(observer)(id, at)
		got := pass(observer, session("keys", id))[0].Activity
		if got == nil || got.HumanInputAt == nil || *got.HumanInputAt != at.Unix() || got.HumanInputBy == nil || got.HumanInputBy.Source != activity.HumanKeys {
			t.Fatalf("after a key: %+v", got)
		}
		// Whichever pane the session's activity is read from, it says so.
		srv.run("select-pane", "-t", "="+"keys:.0")
		if got := pass(observer, session("keys", id))[0].Activity; got.HumanInputAt == nil || *got.HumanInputAt != at.Unix() {
			t.Fatalf("with the other pane active: %+v", got)
		}
		if tmuxTyped(nil) != nil {
			t.Fatal("no observer, and still a listener")
		}

		// The agent's own viewers tell its observer.
		viewer := activity.NewObserver(activity.Options{})
		h := start(t, func(options *Options) { options.Activity = viewer })
		h.welcome(nil)
		target := protocol.NewTerminalTarget()
		target.Kind = protocol.TerminalSession
		name, sessionID := "keys", "$7"
		target.Session, target.TmuxID = &name, &sessionID
		target.Cols, target.Rows = 80, 24
		h.session.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t1", Target: target}})
		waitUntil(t, "the terminal to open", func() bool { return h.agent.terminals.Count() == 1 })
		wheel := "wheel"
		h.session.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalInput{Type: protocol.TermInput, TermID: "t1", Data: "\x1b[A", Source: &wheel}})
		h.session.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalInput{Type: protocol.TermInput, TermID: "t1", Data: "\x1b[I"}})
		time.Sleep(settle)
		if viewer.TmuxTypedAt(sessionID) != 0 {
			t.Fatal("a wheel or a focus report through the agent's viewer read as typing")
		}
		h.session.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalInput{Type: protocol.TermInput, TermID: "t1", Data: "y"}})
		waitUntil(t, "the agent's viewer to tell its observer", func() bool { return viewer.TmuxTypedAt(sessionID) > 0 })
	})

	t.Run("[TC-PDAGENT-281] a key typed into a tmux session a dispatch named brings the heartbeat forward", func(t *testing.T) {
		srv := newTypedTmux(t, binary)
		srv.newSession("beat")
		viewer := activity.NewObserver(activity.Options{})
		h := start(t, func(options *Options) { options.Activity = viewer })
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		waitUntil(t, "the first heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 1 })
		target := protocol.NewTerminalTarget()
		target.Kind = protocol.TerminalSession
		name, sessionID := "beat", "$9"
		target.Session, target.TmuxID = &name, &sessionID
		target.Cols, target.Rows = 80, 24
		h.session.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t9", Target: target}})
		waitUntil(t, "the terminal to open", func() bool { return h.agent.terminals.Count() == 1 })
		lookAt(h, "tmux", sessionID)
		if took, beat := keyBeat(h, "t9"); !beat || took > time.Second {
			t.Fatalf("the heartbeat came %v after the key (one came: %v)", took, beat)
		}
	})

	t.Run("[TC-PDAGENT-289] a key typed into a tmux session no dispatch named waits for the regular heartbeat", func(t *testing.T) {
		srv := newTypedTmux(t, binary)
		srv.newSession("quiet")
		viewer := activity.NewObserver(activity.Options{})
		h := start(t, func(options *Options) { options.Activity = viewer })
		h.welcome(func(config *protocol.AgentConfig) { config.HeartbeatSec = 3600 })
		waitUntil(t, "the first heartbeat", func() bool { return countFrames[*protocol.HeartbeatFrame](h) == 1 })
		target := protocol.NewTerminalTarget()
		target.Kind = protocol.TerminalSession
		name, sessionID := "quiet", "$8"
		target.Session, target.TmuxID = &name, &sessionID
		target.Cols, target.Rows = 80, 24
		h.session.send(&protocol.TerminalDownstream{Frame: &protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "t8", Target: target}})
		waitUntil(t, "the terminal to open", func() bool { return h.agent.terminals.Count() == 1 })
		if _, beat := keyBeat(h, "t8"); beat {
			t.Fatal("a key in a session no dispatch named brought a heartbeat forward")
		}
		// A dispatch to another session does not name this one.
		lookAt(h, "tmux", "$7")
		if _, beat := keyBeat(h, "t8"); beat {
			t.Fatal("a dispatch to $7 brought $8's heartbeat forward")
		}
		if waited := viewer.TmuxTypedAt(sessionID); waited == 0 {
			t.Fatal("the observer did not hear the key: it still counts as a person's")
		}
	})

	t.Run("[TC-PDAGENT-251] the keys a run sends into a tmux session are not a person's", func(t *testing.T) {
		srv := newTypedTmux(t, binary)
		observer := activity.NewObserver(activity.Options{})
		id := srv.newSession("run")
		target := tmuxDispatch{tmux: srv.wrapper, observer: observer, snapshot: activity.Snapshot, id: id}
		var seen dispatchLook
		for deadline := time.Now().Add(5 * time.Second); ; {
			seen, err = target.look(ctx)
			if err == nil && seen.pgid > 0 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("the pane did not settle: %v", err)
			}
			time.Sleep(50 * time.Millisecond)
		}
		for _, key := range []string{"y", "down", "escape"} {
			if err := target.press(ctx, seen, key); err != nil {
				t.Fatal(err)
			}
		}
		if got := pass(observer, session("run", id))[0].Activity; got == nil || got.HumanInputAt != nil {
			t.Fatalf("a run's keys read as a person's: %+v", got)
		}
	})

	t.Run("[TC-PDAGENT-252] a key typed into a session that ended, or into the server before, says nothing about the session that takes its id", func(t *testing.T) {
		srv := newTypedTmux(t, binary)
		stopServer := func() {
			t.Helper()
			raw, err := exec.Command(srv.wrapper, "display-message", "-p", "#{pid}").Output()
			if err != nil {
				return
			}
			server, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
			srv.run("kill-server")
			// kill-server answers before the server has exited.
			for deadline := time.Now().Add(5 * time.Second); server > 0 && syscall.Kill(server, 0) == nil; {
				if time.Now().After(deadline) {
					t.Fatal("the server did not exit")
				}
				time.Sleep(20 * time.Millisecond)
			}
		}
		stopServer()
		observer := activity.NewObserver(activity.Options{})
		typed := tmuxTyped(observer)
		gone, stays := srv.newSession("gone"), srv.newSession("stays")
		pass(observer, session("gone", gone), session("stays", stays))
		typed(gone, time.Now())
		typed(stays, time.Now())
		srv.run("kill-session", "-t", "=gone")
		pass(observer, session("stays", stays))
		if observer.TmuxTypedAt(gone) != 0 {
			t.Fatal("the ended session's key was kept")
		}
		if observer.TmuxTypedAt(stays) == 0 {
			t.Fatal("a live session's key was dropped")
		}

		// A server started again numbers its sessions from $0 again.
		stopServer()
		srv.newSession("again0")
		again := srv.newSession("again")
		if again != stays {
			t.Fatalf("the new server's session is %s, not %s: this does not test an id used again", again, stays)
		}
		if got := pass(observer, session("again", again))[0].Activity; got == nil || got.HumanInputAt != nil {
			t.Fatalf("the server before's key read on the new server's %s: %+v", again, got)
		}
	})
}

// typedTmux is a tmux server of one subtest's own. The wrapper is the only tmux on
// PATH while the subtest runs, so the agent's pass, which finds tmux by name, reaches
// this server and no other.
//
// ⚠ ONE SERVER PER SUBTEST, NOT ONE FOR THE TEST. With one shared server, the cleanup
// of a subtest that killed the server's last session left the server exiting in the
// background, and the next subtest's new-session could reach it on the way out:
// "server exited unexpectedly". A socket of its own cannot be reached by a server
// another subtest is stopping, so no subtest has to know how the one before it ended.
//
// The socket stays under /tmp with a short name rather than t.TempDir(), which is
// named after the subtest: a unix socket path is capped at 108 bytes.
type typedTmux struct {
	t       *testing.T
	wrapper string
}

func newTypedTmux(t *testing.T, binary string) *typedTmux {
	t.Helper()
	root, err := os.MkdirTemp("/tmp", "pdmux-typed-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	socket := filepath.Join(root, "s")
	bin := filepath.Join(root, "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	wrapper := filepath.Join(bin, "tmux")
	if err := os.WriteFile(wrapper, fmt.Appendf(nil, "#!/bin/sh\nexec %q -S %q -f /dev/null \"$@\"\n", binary, socket), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Cleanup(func() { _ = exec.Command(binary, "-S", socket, "kill-server").Run() })
	return &typedTmux{t: t, wrapper: wrapper}
}

// run fails the subtest that owns the server, never its parent: a FailNow on the
// parent from inside a subtest panics and hides the tmux error it was reporting.
func (s *typedTmux) run(args ...string) string {
	s.t.Helper()
	out, err := exec.Command(s.wrapper, args...).CombinedOutput()
	if err != nil {
		s.t.Fatalf("tmux %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func (s *typedTmux) newSession(name string) string {
	s.t.Helper()
	s.run("new-session", "-d", "-s", name, "-x", "80", "-y", "10", "exec cat")
	s.run("split-window", "-t", "="+name+":", "exec cat")
	return s.run("display-message", "-p", "-t", "="+name+":", "#{session_id}")
}
