package agent

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// A long answer has its beginning out of sight, and with it the row that Enter took. The CLI's
// hook for the dialog's own call still says which answer went in.
func TestAnswerOutOfSight(t *testing.T) {
	long := rowWords(700)
	folder := questionsOf("Which folder?")
	plan := protocol.NewMuxAsk()
	plan.Kind, plan.ID = activity.AskPlan, folder.ID
	event := func(name, tool, call string, extra map[string]any) string {
		payload := map[string]any{"hook_event_name": name, "tool_name": tool, "tool_use_id": call, "session_id": "s", "tool_input": map[string]any{}}
		for key, value := range extra {
			payload[key] = value
		}
		raw, _ := json.Marshal(payload)
		return string(raw)
	}
	questions := map[string]any{"tool_input": map[string]any{"questions": []any{map[string]any{"question": "Which folder?", "header": "Folder", "options": []any{map[string]any{"label": "one"}, map[string]any{"label": "two"}}}}}}
	result := func(answer, note string) map[string]any {
		response := map[string]any{"answers": map[string]any{"Which folder?": answer}}
		if note != "" {
			response["annotations"] = map[string]any{"Which folder?": map[string]any{"notes": note}}
		}
		return map[string]any{"tool_response": response}
	}
	answered := func(call, answer, note string) []string {
		return []string{event("PostToolUse", "AskUserQuestion", call, result(answer, note))}
	}

	for _, c := range []struct {
		name, screens string
		ask           *protocol.MuxAsk
		// hooks are the payloads that come after Enter, late looks after it; nil for none.
		hooks []string
		late  int
		// want is the answer to keys, code the one for an AI's answer when that is another.
		want, code string
	}{
		{"the hook has the text as the answer", "one-long-58", folder, answered("q1", long, ""), 0, "ok", ""},
		{"it comes a few looks later", "one-long-58", folder, answered("q1", long, ""), 4, "ok", ""},
		{"it lost the space at the text's end", "one-long-58", folder, answered("q1", long+" ", ""), 0, "ok", ""},
		{"and the CLI went on at once", "one-long-58", folder, append(answered("q1", long, ""), event("PreToolUse", "Bash", "b1", nil), event("PostToolUse", "Bash", "b1", nil)), 0, "ok", ""},
		{"the text is another row's note", "one-long-58", folder, answered("q1", "two", long), 0, "KEYS_NO_EFFECT", "ASK_CHANGED"},
		{"another row is the answer", "one-long-58", folder, answered("q1", "two", ""), 3, "KEYS_NO_EFFECT", "ASK_CHANGED"},
		{"the hook speaks of another question", "one-long-58", folder, answered("q0", long, ""), 0, "KEYS_NO_EFFECT", "ASK_CHANGED"},
		{"no hook comes", "one-long-58", folder, nil, 0, "KEYS_NO_EFFECT", "ASK_CHANGED"},
		{"a plan was approved", "plan-58", &plan, []string{event("PostToolUse", "ExitPlanMode", "q1", nil)}, 2, "KEYS_NO_EFFECT", "ASK_CHANGED"},
		{"a plan was sent back, which no hook says", "plan-58", &plan, nil, 0, "ok", ""},
	} {
		t.Run("[TC-PDAUTO-689] an answer whose row went out of sight is a success only when the CLI's hook says so: "+c.name, func(t *testing.T) {
			for _, judged := range []bool{false, true} {
				store := &activity.HookStore{Dir: filepath.Join(t.TempDir(), "hooks")}
				apply := func(payload string) {
					update, ok := activity.ParseHook("claude", []byte(payload))
					if !ok {
						t.Fatalf("not read: %s", payload)
					}
					if err := store.Apply("n-row", "claude", update, 700, time.Now().UnixMilli()); err != nil {
						t.Fatal(err)
					}
				}
				tool, input := "AskUserQuestion", questions
				if c.ask == &plan {
					tool, input = "ExitPlanMode", map[string]any{"tool_input": map[string]any{"plan": "Do it"}}
				}
				apply(event("PreToolUse", tool, "q1", input))
				record, _ := store.Read("n-row")
				ask := *c.ask
				ask.ID = record.Ask.ID

				tape := tapeOf(t, c.screens, &ask)
				tape.closes, tape.key = true, "n-row"
				looks := 0
				tape.behind = func() {
					if looks++; looks == c.late+1 {
						for _, payload := range c.hooks {
							apply(payload)
						}
					}
				}
				d := quick()
				d.observer = activity.NewObserver(activity.Options{Hooks: store, Now: time.Now, TranscriptRoots: []string{}})
				text := long
				if c.ask == &plan {
					text = "use the cache" // The words in the plan-58 recording.
				}
				command := protocol.AgentDispatch{Action: "keys", Text: text, Submit: true}
				want := c.want
				if judged {
					if c.ask == &plan {
						break // its row is found on the whole dialog, which plan-58 does not show
					}
					first := rowScreens(t, "one-option-58")[0]
					tape.opened = &first
					command = answerOf("own", func(command *protocol.AgentDispatch) {
						command.Text, command.Submit, command.AskID = long, true, ask.ID
					})
					if c.code != "" {
						want = c.code
					}
				}
				ctx, stop := context.WithTimeout(context.Background(), 2*time.Second)
				_, err := d.run(ctx, tape, command)
				stop()
				codeIs(t, err, want)
				if got := strings.Join(tape.writes, "|"); !strings.HasSuffix(got, "\r") {
					t.Errorf("no Enter: %q", got)
				}
			}
		})
	}
}
