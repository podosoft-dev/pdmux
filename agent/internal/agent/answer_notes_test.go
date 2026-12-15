package agent

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

func TestAnswerNotes(t *testing.T) {
	t.Run("[TC-PDAGENT-380] the AI's own Escape is noted, so the idle prompt after it is an ended turn though the hook still says waiting", func(t *testing.T) {
		// A refused permission fires no hook: the record still says waiting with the ask.
		store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "activity")}
		ask := protocol.NewMuxAsk()
		tool := "Bash"
		ask.Kind, ask.Text, ask.Tool = "permission", "./test.sh", &tool
		if err := store.Write("n-refuse", activity.HookRecord{Adapter: "claude", State: activity.StateWaiting, Event: "PermissionRequest", At: time.Now().Add(-time.Second).UnixMilli(), PID: 600, Ask: &ask}); err != nil {
			t.Fatal(err)
		}
		observer := activity.NewObserver(activity.Options{Snapshot: func() (activity.Table, bool) { return planTable{}, true }, Hooks: store})
		idle := activity.Screen{Lines: []string{"❯ ", "  ? for shortcuts"}}
		judge := func() *protocol.MuxActivity {
			return observer.Begin().Observe(activity.Target{Key: "n-refuse", ShellPID: 100, Screen: func() (activity.Screen, bool) { return idle, true }})
		}
		if before := judge(); before.State != activity.StateWaiting {
			t.Fatalf("before the Escape the hook's waiting holds: %+v", before)
		}
		dialog := dialogLook("permission", "occ-1", recordedDialog(t, "x1-dialog"))
		dialog.key = "n-refuse"
		session := &scripted{looks: []dispatchLook{dialog, at("busy", "claude"), at("idle", "claude"), at("idle", "claude"), at("busy", "claude")}}
		d := quick()
		d.observer = observer
		_, _ = d.run(context.Background(), session, answerOf("refuse", func(c *protocol.AgentDispatch) { c.Text = "no" }))
		if len(session.writes) == 0 || session.writes[0] != "key:escape" {
			t.Fatalf("writes %q", session.writes)
		}
		if after := judge(); after.State != activity.StateIdle || after.Ended == nil || *after.Ended != activity.EndedInterrupt {
			t.Fatalf("after the AI's Escape the idle prompt must be an ended turn: %+v", after)
		}
	})

	t.Run("[TC-PDAGENT-381] the looks read only the tmux sessions a run named within dispatchedFor", func(t *testing.T) {
		now := time.Now()
		var d dispatchedSessions
		d.note("tmux:$2", now.Add(-time.Second))
		d.note("native:n-1", now.Add(-time.Second))
		// Noted at its own time, so the note itself keeps it: only heldTmux can drop it.
		d.note("tmux:$1", now.Add(-dispatchedFor-time.Second))
		if held := d.heldTmux(now); !slices.Equal(held, []string{"$2"}) {
			t.Fatalf("held %s, want only $2: a session no run named for dispatchedFor brings no look", strings.Join(held, ","))
		}
	})
}
