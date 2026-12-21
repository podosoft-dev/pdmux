package term

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/session"
)

// A passive pane (a view of somebody else's session) only ever joins a session that is there. Its target was taken
// from the host's last report, so the session can end before the open reaches the agent; then the open fails and
// nothing is created, where any other open goes on creating the session as before.

func passive(target protocol.TerminalTarget) protocol.TerminalTarget {
	yes := true
	target.Passive = &yes
	return target
}

func named(name string) protocol.TerminalTarget {
	return protocol.TerminalTarget{Kind: protocol.TerminalSession, Session: &name, Cols: 80, Rows: 24}
}

// failureOf waits for the open of termID to end, and is what the agent answered: the refusal, or "" when it opened.
func (r *restoreRig) failureOf(t *testing.T, termID string) string {
	t.Helper()
	var message string
	waitFor(t, 2*time.Second, "ready or error", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, frame := range r.frames {
			switch f := frame.(type) {
			case *protocol.TerminalReady:
				if f.TermID == termID {
					return true
				}
			case *protocol.TerminalError:
				if f.TermID == termID {
					message = f.Message
					return true
				}
			}
		}
		return false
	})
	return message
}

func (r *restoreRig) nativeSessions(t *testing.T) []session.Info {
	t.Helper()
	list, err := r.client.Request(context.Background(), session.Request{Action: "list"})
	if err != nil {
		t.Fatalf("list native sessions: %v", err)
	}
	return list.Sessions
}

// tmuxRig is a manager whose tmux knows the sessions the test names, recording every spawn and frame.
type tmuxRig struct {
	manager *Manager
	mu      sync.Mutex
	frames  []protocol.TerminalServerFrame
	spawns  []Spec
}

func newTmuxRig(t *testing.T, sessions map[string]string) *tmuxRig {
	t.Helper()
	rig := &tmuxRig{}
	rig.manager = NewManager(Options{
		Which: muxInstalled,
		Tmux: func(args ...string) (string, error) {
			if len(args) > 0 && args[0] == "-V" {
				return "tmux 3.4\n", nil
			}
			if len(args) > 3 && args[0] == "display-message" {
				name := strings.TrimSuffix(strings.TrimPrefix(args[3], "="), ":")
				for id, has := range sessions {
					if has == name {
						return id + "\n", nil
					}
				}
				return "", errors.New("can't find session: " + name)
			}
			return "", nil
		},
		Spawn: func(spec Spec) (Process, error) {
			rig.mu.Lock()
			rig.spawns = append(rig.spawns, spec)
			rig.mu.Unlock()
			return newFakePty(), nil
		},
		Send: func(frame protocol.TerminalServerFrame) {
			rig.mu.Lock()
			rig.frames = append(rig.frames, frame)
			rig.mu.Unlock()
		},
	})
	t.Cleanup(rig.manager.CloseAll)
	return rig
}

func (r *tmuxRig) failureOf(t *testing.T, termID string) string {
	t.Helper()
	var message string
	waitFor(t, 2*time.Second, "ready or error", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, frame := range r.frames {
			switch f := frame.(type) {
			case *protocol.TerminalReady:
				if f.TermID == termID {
					return true
				}
			case *protocol.TerminalError:
				if f.TermID == termID {
					message = f.Message
					return true
				}
			}
		}
		return false
	})
	return message
}

func (r *tmuxRig) spawned() []Spec {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.spawns)
}

func TestPassiveOpenCreatesNothing(t *testing.T) {
	t.Run("[TC-PDTEAM-194] a passive tmux target by name resolves to an attach only, never to new -A", func(t *testing.T) {
		resolved, err := ResolveTarget(passive(named("w1")), nil)
		if err != nil {
			t.Fatal(err)
		}
		if want := []string{"attach-session", "-t", "=w1"}; !slices.Equal(resolved.Args, want) {
			t.Fatalf("passive args = %q, want %q", resolved.Args, want)
		}
		// Any other open keeps attach-or-create.
		resolved, err = ResolveTarget(named("w1"), nil)
		if err != nil {
			t.Fatal(err)
		}
		if want := []string{"new", "-A", "-s", "w1"}; !slices.Equal(resolved.Args, want) {
			t.Fatalf("args = %q, want %q", resolved.Args, want)
		}
	})

	t.Run("[TC-PDTEAM-194] a passive open of a tmux session that ended fails and starts no tmux", func(t *testing.T) {
		rig := newTmuxRig(t, map[string]string{})
		rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "v1", Target: passive(named("w1"))})
		if got := rig.failureOf(t, "v1"); got != "SESSION_NOT_FOUND" {
			t.Fatalf("answer = %q, want SESSION_NOT_FOUND", got)
		}
		if spawns := rig.spawned(); len(spawns) != 0 {
			t.Fatalf("a passive open started tmux: %+v", spawns)
		}
		// A person's open of the same name still creates it.
		rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "p1", Target: named("w1")})
		if got := rig.failureOf(t, "p1"); got != "" {
			t.Fatalf("a person's open failed: %q", got)
		}
		if spawns := rig.spawned(); len(spawns) != 1 || !slices.Equal(spawns[0].Args[:4], []string{"new", "-A", "-s", "w1"}) {
			t.Fatalf("spawns = %+v, want one new -A", spawns)
		}
	})

	t.Run("[TC-PDTEAM-194] a passive open of a live tmux session attaches to it by id", func(t *testing.T) {
		rig := newTmuxRig(t, map[string]string{"$3": "w1"})
		rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "v1", Target: passive(named("w1"))})
		if got := rig.failureOf(t, "v1"); got != "" {
			t.Fatalf("answer = %q, want it opened", got)
		}
		if spawns := rig.spawned(); len(spawns) != 1 || !slices.Equal(spawns[0].Args[:3], []string{"attach-session", "-t", "$3"}) {
			t.Fatalf("spawns = %+v, want an attach to $3", spawns)
		}
	})

	t.Run("[TC-PDTEAM-194] a passive pane saved on a tmux session that is gone is not reopened as a native session", func(t *testing.T) {
		rig := newRestoreRig(t, "", muxInstalled, listing(map[string]string{}, true))
		rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "v1", Target: passive(savedTmux("$0", "claude-1"))})
		if got := rig.failureOf(t, "v1"); got != "SESSION_NOT_FOUND" {
			t.Fatalf("answer = %q, want SESSION_NOT_FOUND", got)
		}
		if sessions := rig.nativeSessions(t); len(sessions) != 0 {
			t.Fatalf("a passive open created native sessions: %+v", sessions)
		}
		if spawns := rig.tmuxSpawns(); len(spawns) != 0 {
			t.Fatalf("a passive open started tmux: %+v", spawns)
		}
	})

	t.Run("[TC-PDTEAM-194] a passive native attach to a session that ended fails and creates nothing; a passive create still creates", func(t *testing.T) {
		rig := newRestoreRig(t, "", muxInstalled, nil)
		native := "native"
		// What the server sends for a view pane: intent attach, by name or by the session's id.
		attach := "attach"
		byName := named("w1")
		byName.Backend, byName.Intent = &native, &attach
		gone := "00000000-0000-4000-8000-000000000001"
		byID := protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &native, Intent: &attach, SessionID: &gone, Cols: 80, Rows: 24}
		for termID, target := range map[string]protocol.TerminalTarget{"v1": byName, "v2": byID} {
			rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: termID, Target: passive(target)})
			if got := rig.failureOf(t, termID); got != "SESSION_NOT_FOUND" {
				t.Fatalf("%s: answer = %q, want SESSION_NOT_FOUND", termID, got)
			}
		}
		if sessions := rig.nativeSessions(t); len(sessions) != 0 {
			t.Fatalf("a passive attach created native sessions: %+v", sessions)
		}
		// The server's headless terminal creates a session as a passive viewer (no person sizes it): unchanged.
		create := "create"
		headless := named("w1")
		headless.Backend, headless.Intent = &native, &create
		rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "h1", Target: passive(headless)})
		if got := rig.failureOf(t, "h1"); got != "" {
			t.Fatalf("a passive create failed: %q", got)
		}
		if sessions := rig.nativeSessions(t); len(sessions) != 1 || sessions[0].Name != "w1" {
			t.Fatalf("native sessions = %+v, want w1", sessions)
		}
	})

	t.Run("[TC-PDTEAM-201] a passive open of a native session a restart ended leaves it stored; a person's brings it back", func(t *testing.T) {
		id := "d5ac0000-0000-4000-8000-000000000002"
		rig := newRestoreRig(t, storedSession(t, id, "w2"), muxInstalled, nil)
		native, attach, name := "native", "attach", "w2"
		target := protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &native, Intent: &attach, Session: &name, SessionID: &id, Cols: 80, Rows: 24}
		rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "v1", Target: passive(target)})
		if got := rig.failureOf(t, "v1"); got != "SESSION_NOT_FOUND" {
			t.Fatalf("answer = %q, want SESSION_NOT_FOUND", got)
		}
		if sessions := rig.nativeSessions(t); len(sessions) != 0 {
			t.Fatalf("a passive open brought a stored session back: %+v", sessions)
		}
		// The pane of a person who may type there still gets it, under its own id.
		rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "p1", Target: target})
		if got := rig.failureOf(t, "p1"); got != "" {
			t.Fatalf("a person's open failed: %q", got)
		}
		if sessions := rig.nativeSessions(t); len(sessions) != 1 || sessions[0].ID != id {
			t.Fatalf("native sessions = %+v, want the stored one", sessions)
		}
		// Now it runs, a passive pane joins it: a view, and the pane the server types through.
		rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "v2", Target: passive(target)})
		if got := rig.failureOf(t, "v2"); got != "" {
			t.Fatalf("a passive open of a running session failed: %q", got)
		}
	})
}

func TestSessionWithoutAnAnswer(t *testing.T) {
	native, attach, missing := "native", "attach", "00000000-0000-4000-8000-000000000003"
	result := func(t *testing.T, rig *restoreRig, termID, action string) *protocol.TerminalSessionResult {
		t.Helper()
		rig.manager.Handle(&protocol.TerminalSessionControl{Type: protocol.TermSessionControl, TermID: termID, SessionID: missing, Action: action})
		var got *protocol.TerminalSessionResult
		waitFor(t, 2*time.Second, "the answer to "+action, func() bool {
			rig.mu.Lock()
			defer rig.mu.Unlock()
			for _, frame := range rig.frames {
				if f, ok := frame.(*protocol.TerminalSessionResult); ok && f.TermID == termID {
					got = f
				}
			}
			return got != nil
		})
		return got
	}

	t.Run("[TC-PDAUTO-640] ending a session that a silent engine may run is not done", func(t *testing.T) {
		rig := newRestoreRig(t, "", muxInstalled, nil)
		if got := result(t, rig, "c1", "terminate"); got.Error != "" {
			t.Errorf("one that every engine says is gone: %q", got.Error)
		}
		silentSlot(t, rig.client.Root)
		for _, action := range []string{"terminate", "history"} {
			if got := result(t, rig, "c2-"+action, action); got.Error != "SESSION_CONNECTION_LOST" {
				t.Errorf("%s: %q", action, got.Error)
			}
		}
	})

	t.Run("[TC-PDAUTO-640] a pane on such a session is not told that it is gone", func(t *testing.T) {
		rig := newRestoreRig(t, "", muxInstalled, nil)
		silentSlot(t, rig.client.Root)
		target := protocol.TerminalTarget{Kind: protocol.TerminalSession, Backend: &native, Intent: &attach, SessionID: &missing, Cols: 80, Rows: 24}
		for termID, target := range map[string]protocol.TerminalTarget{"v1": passive(target), "p1": target} {
			rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: termID, Target: target})
			if got := rig.failureOf(t, termID); got != "SESSION_CONNECTION_LOST" {
				t.Errorf("%s: %q", termID, got)
			}
		}
		if sessions := rig.nativeSessions(t); len(sessions) != 0 {
			t.Errorf("a session was created: %+v", sessions)
		}
	})

	t.Run("[TC-PDAUTO-640] a pane that only looks is not told so by a tmux that gave no answer", func(t *testing.T) {
		rig := newTmuxRig(t, nil)
		rig.manager.tmux = func(...string) (string, error) { return "", fmt.Errorf("tmux display-message: %w", errTmuxSilent) }
		rig.manager.Handle(&protocol.TerminalOpen{Type: protocol.TermOpen, TermID: "v1", Target: passive(named("w1"))})
		if got := rig.failureOf(t, "v1"); got != TmuxSilentMessage {
			t.Errorf("answer = %q", got)
		}
		if spawns := rig.spawned(); len(spawns) != 0 {
			t.Errorf("a passive open started tmux: %+v", spawns)
		}
	})
}
