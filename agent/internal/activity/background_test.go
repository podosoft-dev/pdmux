package activity

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// What Claude Code leaves running when its turn ends (background.go). The
// events and their order are the ones hooks that only logged their input
// recorded with Claude Code 2.1.346 (2026-12-14); the screens are captures of
// the same version.

// secretWords stands for what a task's description and command may hold.
const secretWords = "token=hunter2"

// tasks is a `background_tasks` list of these kinds, with the fields the CLI sends.
func tasks(kinds ...string) []map[string]string {
	list := []map[string]string{}
	for i, kind := range kinds {
		list = append(list, map[string]string{
			"id": fmt.Sprint("task", i), "type": kind, "status": "running",
			"description": "deploy with " + secretWords, "command": "deploy --" + secretWords, "agent_type": "general-purpose",
		})
	}
	return list
}

// bgRig is an ownRig whose terminal shows an idle prompt, as Claude Code's does
// while what it left running works on.
type bgRig struct {
	*ownRig
	screen   string
	revision int
}

type hookFieldsOf map[string]any

// newBgRig is a rig in a turn that has just started a subagent.
func newBgRig(t *testing.T) *bgRig {
	r := &bgRig{ownRig: newOwnRig(t, "claude"), screen: "cl80-idle-shell"}
	r.event("UserPromptSubmit", hookFieldsOf{"prompt": "review it"})
	r.wait(5 * time.Second)
	r.event("PreToolUse", hookFieldsOf{"tool_name": "Agent", "tool_use_id": "u1", "tool_input": hookFieldsOf{}})
	r.event("PostToolUse", hookFieldsOf{"tool_name": "Agent", "tool_use_id": "u1", "tool_input": hookFieldsOf{}})
	r.wait(5 * time.Second)
	return r
}

// event is one hook of the CLI, reaching the agent's hook command now.
func (r *bgRig) event(name string, fields hookFieldsOf) {
	r.t.Helper()
	r.seq++
	r.eventAt(r.seq, name, fields)
}

// eventAt is event for one that reached its hook at stamp.
func (r *bgRig) eventAt(stamp int64, name string, fields hookFieldsOf) {
	r.t.Helper()
	payload := hookFieldsOf{"hook_event_name": name}
	for key, value := range fields {
		payload[key] = value
	}
	data, err := json.Marshal(payload)
	if err != nil {
		r.t.Fatal(err)
	}
	update, ok := ParseHook(r.adapter, data)
	if !ok {
		return // An event the state is not read from: the record stays (SubagentStop).
	}
	if err := r.store.ApplyAt(ownKey, r.adapter, update, r.pid, r.clock.UnixMilli(), stamp); err != nil {
		r.t.Fatal(err)
	}
}

// look is what the agent reports now.
func (r *bgRig) look() *protocol.MuxActivity {
	r.t.Helper()
	pass := r.observer.Begin()
	defer pass.End()
	got := pass.Observe(Target{Key: ownKey, ShellPID: 100, Revision: fmt.Sprint(r.revision), Screen: func() (Screen, bool) {
		return loadScreen(r.t, r.screen), true
	}})
	if got == nil {
		r.t.Fatal("the terminal was not judged")
	}
	return got
}

// reads fails unless the agent reports this: the state, how the turn ended and
// what is left, as `idle stop 1/0`, with `?` for what it does not know.
func (r *bgRig) reads(when, want string) {
	r.t.Helper()
	got := r.look()
	ended, left := "?", "?"
	if got.Ended != nil {
		ended = *got.Ended
	}
	if got.Background != nil {
		left = fmt.Sprintf("%d/%d", got.Background.Agents, got.Background.Others)
	}
	if line := got.State + " " + ended + " " + left; line != want {
		r.t.Fatalf("%s: reported %q, want %q", when, line, want)
	}
}

func TestBackgroundLeftRunning(t *testing.T) {
	inSubagent := func(fields hookFieldsOf) hookFieldsOf {
		fields["agent_id"], fields["agent_type"] = "a1", "general-purpose"
		return fields
	}
	command := func() hookFieldsOf {
		return hookFieldsOf{"tool_name": "Bash", "tool_use_id": "s1", "tool_input": hookFieldsOf{"command": "sleep 200"}}
	}

	t.Run("[TC-PDAGENT-470] the count comes with the idle state, and zero once the turn its result started has ended", func(t *testing.T) {
		r := newBgRig(t)
		r.reads("the turn runs", "busy ? ?")
		r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent"), "session_crons": []any{}})
		r.reads("the turn ended and a subagent works on", "idle stop 1/0")
		r.startAgent()
		r.reads("the pdmux agent started again", "idle stop 1/0")
		r.event("SubagentStop", inSubagent(hookFieldsOf{"background_tasks": tasks("subagent")}))
		r.reads("the subagent ended, and says itself still runs", "idle stop 1/0")
		r.event("UserPromptSubmit", hookFieldsOf{"prompt": "<task-notification>\n<task-id>task0</task-id>\n</task-notification>"})
		r.reads("its result wakes the CLI", "busy ? ?")
		r.wait(5 * time.Second)
		r.event("Stop", hookFieldsOf{"background_tasks": tasks(), "session_crons": []any{}})
		r.reads("that turn ended with nothing left", "idle stop 0/0")
	})

	t.Run("[TC-PDAGENT-471] what ends by itself is counted apart from what may not", func(t *testing.T) {
		r := newBgRig(t)
		r.event("Stop", hookFieldsOf{
			"background_tasks": tasks("subagent", "shell", "workflow", "monitor", "MCP task", "teammate", "cloud session", "a kind of tomorrow"),
			"session_crons":    []hookFieldsOf{{"id": "c1", "schedule": "* * * * *", "recurring": true, "prompt": secretWords}},
		})
		r.reads("eight tasks and a schedule", "idle stop 2/6")

		var kinds []string
		for range 1200 {
			kinds = append(kinds, "subagent", "shell")
		}
		r.event("Stop", hookFieldsOf{"background_tasks": tasks(kinds...)})
		r.reads("more than the contract takes", "idle stop 999/999")
	})

	t.Run("[TC-PDAGENT-472] nothing is reported where the CLI did not say", func(t *testing.T) {
		r := newBgRig(t)
		r.event("Stop", hookFieldsOf{})
		r.reads("a CLI that sends no list", "idle stop ?")
		for _, odd := range []any{nil, "two", hookFieldsOf{"type": "subagent"}, []any{1, 2}} {
			r.event("Stop", hookFieldsOf{"background_tasks": odd})
			r.reads(fmt.Sprintf("a list that is none (%v)", odd), "idle stop ?")
		}
		r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		r.reads("a CLI that sends one", "idle stop 1/0")
		r.event("SessionStart", hookFieldsOf{"source": "clear"})
		r.reads("/clear", "idle ? ?")
		r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		r.event("StopFailure", hookFieldsOf{"error": "rate_limit"})
		r.reads("a turn that failed", "idle failure ?")

		r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		r.runCLI(700)
		r.reads("another run of the CLI, before it says anything", "idle ? ?")
		r.event("SessionStart", hookFieldsOf{"source": "resume"})
		r.reads("another run of the CLI, before its first turn ends", "idle ? ?")

		codex := &bgRig{ownRig: newOwnRig(t, "codex"), screen: "cx-idle"}
		codex.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		if record, ok := codex.store.Read(ownKey); !ok || record.Rest.Ended != EndedStop || record.Rest.Background != nil {
			t.Fatalf("Codex sends no such list, and its record is %+v (%v)", record.Rest, ok)
		}
	})

	t.Run("[TC-PDAGENT-473] a subagent's events and a notification leave the count, a new turn clears it", func(t *testing.T) {
		rest := func(r *bgRig) string {
			r.t.Helper()
			record, ok := r.store.Read(ownKey)
			if !ok {
				r.t.Fatal("no record")
			}
			if record.Rest.Background == nil {
				return record.State + " ?"
			}
			return fmt.Sprintf("%s %d/%d", record.State, record.Rest.Background.Agents, record.Rest.Background.Others)
		}
		expect := func(r *bgRig, when, want string) {
			r.t.Helper()
			if got := rest(r); got != want {
				r.t.Fatalf("%s: the record says %q, want %q", when, got, want)
			}
		}
		rested := func(t *testing.T) *bgRig {
			r := newBgRig(t)
			r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent", "shell")})
			return r
		}

		r := rested(t)
		for _, event := range []string{"PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "PreCompact", "PostCompact"} {
			r.event(event, inSubagent(command()))
			if got := rest(r); !strings.HasSuffix(got, " 1/1") {
				t.Fatalf("a subagent's %s: the record says %q", event, got)
			}
		}
		r.event("Notification", hookFieldsOf{"notification_type": "permission_prompt"})
		expect(r, "a notification about a permission", "waiting 1/1")

		for name, fields := range map[string]hookFieldsOf{
			"UserPromptSubmit": {"prompt": "and the tests"}, "PreToolUse": command(), "PostToolUse": command(), "SessionStart": {"source": "clear"},
		} {
			r := rested(t)
			r.event(name, fields)
			if got := rest(r); !strings.HasSuffix(got, " ?") {
				t.Fatalf("the main conversation's %s: the record says %q", name, got)
			}
		}

		// The turn's end and a subagent's call run their hooks at once, and the later one
		// may write first; so may the end of a turn and the prompt of the next.
		r = newBgRig(t)
		r.eventAt(r.seq+2, "PreToolUse", inSubagent(command()))
		r.eventAt(r.seq+1, "Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		expect(r, "the turn's end, written after a subagent's later call", "busy 1/0")
		r = newBgRig(t)
		r.eventAt(r.seq+2, "UserPromptSubmit", hookFieldsOf{"prompt": "and the tests"})
		r.eventAt(r.seq+1, "Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		expect(r, "the turn's end, written after the next prompt", "busy ?")
		// A record left beside the other past the lock's bound is read with it.
		r = newBgRig(t)
		record, _ := r.store.Read(ownKey)
		r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		record.Seq, record.State = r.seq+1, StateBusy
		if err := r.store.writeLate(ownKey, record); err != nil {
			t.Fatal(err)
		}
		expect(r, "a late record that never saw the turn's end", "busy 1/0")
	})

	t.Run("[TC-PDAGENT-474] the CLI's word that it idles clears the agents and not the commands", func(t *testing.T) {
		r := newBgRig(t)
		r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent", "subagent", "shell")})
		r.reads("the turn ended", "idle stop 2/1")
		r.wait(61 * time.Second)
		r.event("Notification", hookFieldsOf{"notification_type": "idle_prompt"})
		r.reads("a minute later", "idle stop 0/1")

		unknown := newBgRig(t)
		unknown.event("Stop", hookFieldsOf{})
		unknown.event("Notification", hookFieldsOf{"notification_type": "idle_prompt"})
		unknown.reads("a CLI that sends no list", "idle stop ?")
	})

	t.Run("[TC-PDAGENT-475] a subagent's long command does not turn the ended turn into an interrupted one", func(t *testing.T) {
		r := newBgRig(t)
		r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		r.reads("the turn ended", "idle stop 1/0")
		r.wait(10 * time.Second)
		r.event("PreToolUse", inSubagent(command()))
		r.reads("the subagent runs a command", "busy ? ?")
		r.wait(quietTurnEnd + 5*time.Second)
		r.reads("the screen has not moved since", "idle stop 1/0")

		r = newBgRig(t)
		r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		r.event("PermissionRequest", inSubagent(command()))
		r.reads("the subagent's question, its box just closed", "waiting ? ?")
		r.wait(waitingGrace + time.Second)
		r.reads("the box stayed closed", "idle stop 1/0")

		r = newBgRig(t)
		r.event("Stop", hookFieldsOf{"background_tasks": tasks("subagent")})
		r.event("PermissionRequest", inSubagent(command()))
		r.reads("the subagent asks", "waiting ? ?")
		r.wait(time.Second)
		r.observer.NoteKeys(ownKey)
		r.reads("a dispatch answered it", "idle stop 1/0")

		// The main conversation's own turn is judged as before.
		r = newBgRig(t)
		r.reads("a turn of the main conversation", "busy ? ?")
		r.wait(quietTurnEnd + 5*time.Second)
		r.reads("its screen reads idle and has not moved", "idle interrupt ?")
	})

	t.Run("[TC-PDAGENT-476] a task's words reach no file and no report", func(t *testing.T) {
		r := newBgRig(t)
		r.event("Stop", hookFieldsOf{
			"background_tasks": tasks("subagent", "shell"),
			"session_crons":    []hookFieldsOf{{"id": "c1", "prompt": "deploy with " + secretWords}},
		})
		report, err := json.Marshal(r.look())
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(report), `"background":{"agents":1,"others":1}`) || strings.Contains(string(report), secretWords) || strings.Contains(string(report), "task0") {
			t.Fatalf("the report is %s", report)
		}
		files := 0
		err = filepath.WalkDir(r.store.Dir, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			data, err := os.ReadFile(path)
			if strings.Contains(string(data), secretWords) || strings.Contains(string(data), "task0") {
				t.Errorf("%s holds a task's words: %s", entry.Name(), data)
			}
			if strings.Contains(string(data), `"agents":1`) {
				files++
			}
			return err
		})
		if err != nil || files != 1 {
			t.Fatalf("%d files hold the count (%v), want the record", files, err)
		}
	})
}
