//go:build unix

package agent

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	nativeSession "github.com/podosoft-dev/pdmux/agent/internal/session"
)

// brokenLister is a session engine that gives no answer.
type brokenLister struct{}

func (brokenLister) Request(context.Context, nativeSession.Request) (nativeSession.Reply, error) {
	return nativeSession.Reply{}, errors.New("no answer")
}

func TestLookThatFailed(t *testing.T) {
	refused := func(a *Agent, op string) string {
		return a.answerLocal(t.Context(), local.Peer{PID: os.Getpid()}, local.Request{Op: op, NoteList: &protocol.LocalNoteList{}}).Code
	}

	t.Run("[TC-PDCOORD-386] a caller is told that it is in no session only after tmux said so", func(t *testing.T) {
		dir := apartFromTmux(t)
		t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
		a := &Agent{}
		a.localSessions = a.findLocalSession
		for exit, want := range map[string]string{
			"exit 1": local.CodeBusy,
			"echo 'no server running on /none' >&2; exit 1": local.CodeNotInSession,
			"exit 0": local.CodeNotInSession,
		} {
			if err := os.WriteFile(filepath.Join(dir, "tmux"), []byte("#!/bin/sh\n"+exit+"\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			if got := refused(a, "noteList"); got != want {
				t.Errorf("tmux ends with %q: %s, want %s", exit, got, want)
			}
		}
	})

	t.Run("[TC-PDCOORD-386] a session engine without an answer counts where the caller runs below one", func(t *testing.T) {
		if _, err := exec.LookPath("tmux"); err != nil {
			t.Skip("tmux is not installed")
		}
		apartFromTmux(t)
		if _, ok, sure := lookupLocalSession(t.Context(), brokenLister{}, os.Getpid()); ok || sure {
			t.Errorf("below an engine: %v %v", ok, sure) // this process counts as the agent
		}
		other := exec.Command("sleep", "30")
		if err := other.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = other.Process.Kill(); _ = other.Wait() })
		real := localParentOf
		localParentOf = func(int) (int, bool) { return 1, true }
		t.Cleanup(func() { localParentOf = real })
		if _, ok, sure := lookupLocalSession(t.Context(), brokenLister{}, other.Process.Pid); ok || !sure {
			t.Errorf("below none: %v %v", ok, sure)
		}
	})

	none := func(sure bool) func(context.Context, int) (protocol.LocalSession, bool, bool) {
		return func(context.Context, int) (protocol.LocalSession, bool, bool) {
			return protocol.LocalSession{}, false, sure
		}
	}
	// hold is what the helper of the CLI that started this process is told.
	hold := func(a *Agent) (code string) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		a.holdInlet(ctx, local.Peer{PID: os.Getpid()}, local.Request{Op: local.OpInlet, Inlet: &local.Inlet{CLI: "claude", PID: os.Getppid()}}, func(line any) error {
			code = line.(local.Response).Code
			cancel()
			return nil
		})
		return code
	}
	for sure, want := range map[bool]string{true: local.CodeNotInSession, false: local.CodeBusy} {
		t.Run("[TC-PDCOORD-386] a helper outside every session is told "+want+", with automatic input off too", func(t *testing.T) {
			if got := hold(&Agent{dispatchOff: true, localSessions: none(sure)}); got != want {
				t.Errorf("%s", got)
			}
		})
	}

	t.Run("[TC-PDCOORD-386] with automatic input off, the helper in a session of this agent stays with it", func(t *testing.T) {
		if os.Getppid() <= 1 {
			t.Skip("started by a container's init, which no CLI is")
		}
		id := inletNative
		a := &Agent{dispatchOff: true, localSessions: func(context.Context, int) (protocol.LocalSession, bool, bool) {
			return protocol.LocalSession{Backend: "native", SessionID: &id}, true, true
		}}
		if got := hold(a); got != local.CodeRequestInvalid {
			t.Errorf("%s", got)
		}
	})

	t.Run("[TC-PDCOORD-386] the pane of a helper that tmux did not name is not known", func(t *testing.T) {
		dir := apartFromTmux(t)
		t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
		if err := os.WriteFile(filepath.Join(dir, "tmux"), []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		if key, sure := inletTerminal(t.Context(), *tmuxSession("$3"), []int{os.Getpid()}); key != "" || sure {
			t.Errorf("%q %v", key, sure)
		}
	})

	t.Run("[TC-PDCOORD-386] what became of a prompt is asked again when the agent that gave it could not look", func(t *testing.T) {
		h := newInletHost(t, "claude", filepath.Join(t.TempDir(), "ledger"))
		if code := h.send(inletCommand("11111111-1111-4111-8111-111111111111")); code != "ok" {
			t.Fatalf("the prompt: %s", code)
		}
		h.localSessions = none(false)
		h.mu.Lock()
		given := h.given[0].ID
		h.mu.Unlock()
		for id, want := range map[string]string{given: local.CodeBusy, "none-1": local.CodeNotInSession} {
			if got := h.settleInlet(t.Context(), local.Peer{PID: 700}, &local.Inlet{ID: id, Outcome: local.InletTaken}).Code; got != want {
				t.Errorf("%s: %s, want %s", id, got, want)
			}
		}
	})

	t.Run("[TC-PDCOORD-386] a note reminder is not called used up when the agent could not look", func(t *testing.T) {
		const pid = 800
		a := &Agent{localSessions: func(_ context.Context, asked int) (protocol.LocalSession, bool, bool) {
			return *tmuxSession("$3"), asked != pid, asked != pid
		}}
		request := local.Request{Op: "noteList", Reminder: "r", NoteList: &protocol.LocalNoteList{UnreadOnly: new(true)}}
		a.localWaits.reminders = map[string]noteReminder{"r": {pid: pid, target: "tmux:$3", expires: time.Now().Add(time.Hour)}}
		if got := a.answerLocal(t.Context(), local.Peer{PID: 700}, request).Code; got != local.CodeBusy {
			t.Errorf("%s", got)
		}
		request.Reminder = "of another agent"
		if got := a.answerLocal(t.Context(), local.Peer{PID: 700}, request).Code; got != local.CodeNotInSession {
			t.Errorf("another agent's: %s", got)
		}
	})
}
