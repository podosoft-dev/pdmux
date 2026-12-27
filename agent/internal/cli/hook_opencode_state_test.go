//go:build linux || darwin

package cli

import (
	"context"
	"encoding/json"
	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"strings"
	"testing"

	"github.com/podosoft-dev/pdmux/agent/internal/local"
)

// opencodeTells is the plugin with the stdin of what it starts in `events`, and `told`, which
// compares what came since the last look.
func opencodeTells() string {
	return strings.Replace(opencodePlugin("/no/agent"), `import { spawn } from "node:child_process";`, `
const events = [];
const spawn = () => ({ on() {}, stdin: { on() {}, end: (payload) => events.push(JSON.parse(payload)) } });
const told = (name, want) => {
  const got = events.splice(0).map((e) => e.event === "question.asked" ? e.state + ":" + e.id : e.state).join(" ");
  if (got !== want) throw Error(name + ": " + got);
};
`, 1) + `
const plugin = await PdmuxActivity();
const send = (type, properties) => plugin.event({ event: { type, properties } });
const ask = (id, sessionID) => send("question.asked", { id, sessionID, questions: [{ question: id, header: "h", options: [] }] });
const gone = (id) => send("session.deleted", { info: { id } });
told("start", "idle");
`
}

func TestOpencodeOnScreen(t *testing.T) {
	t.Run("[TC-PDCOORD-343] only a prompt a person typed says that its conversation is on the screen, not an answer and not a text of the plugin's", func(t *testing.T) {
		agent, said, _ := inletAgent(t, "0", local.InletPrompt{ID: "one", Conversation: "top", Text: inletText})
		payloads := agent + ".payloads"
		// The plugin starts its hooks without waiting for each other: a line is written at once.
		writeFileAt(t, agent, strings.Replace(readText(t, agent), "{ cat > /dev/null; exit 0; }", `{ said=$(cat); printf '%s\n' "$said" >> '`+payloads+`'; exit 0; }`, 1), 0o700)
		runNode(t, opencodePlugin(agent)+`
const parts = (text) => [{ type: "text", text }];
const user = (id, text) => plugin["chat.message"]({}, { message: { id, sessionID: "top", role: "user" }, parts: parts(text) });
const info = { id: "a", sessionID: "top", role: "assistant", time: { completed: 1 }, finish: "stop" };
let given = "";
const plugin = await PdmuxActivity({ client: { session: {
  get: async ({ path: { id } }) => ({ data: { id } }),
  status: async () => ({ data: {} }),
  message: async () => ({ data: { info, parts: parts("the answer") } }),
  promptAsync: async ({ body }) => { given = body.parts[0].text; await user("m2", given); return { response: { ok: true } }; },
} } });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
await user("m1", "typed");
await pause(1200);
await plugin.event({ event: { type: "message.updated", properties: { info } } });
await pause(300);
await user("m3", given);
await pause(300);
`)
		if got := readText(t, said); got != "hook opencode one taken\n" {
			t.Fatalf("said %q", got)
		}
		all := readText(t, payloads)
		for id, want := range map[string]string{"m1": "true", "m2": "false", "a": "false", "m3": "true"} {
			found := false
			for line := range strings.Lines(all) {
				if strings.Contains(line, `"messageID":"`+id+`"`) {
					found = strings.Contains(line, `"on_screen":`+want+",")
				}
			}
			if !found {
				t.Errorf("%s: want on_screen %s in\n%s", id, want, all)
			}
		}
	})
}

// opencodeSays is what the real plugin tells of a turn in conversation "top": a person's
// prompt (m1), the answer (a) and a text of pdmux's that the plugin puts in (m2).
func opencodeSays(t *testing.T, prompt, answer string) map[string]string {
	t.Helper()
	agent, _, _ := inletAgent(t, "0", local.InletPrompt{ID: "one", Conversation: "top", Text: inletText})
	payloads := agent + ".payloads"
	writeFileAt(t, agent, strings.Replace(readText(t, agent), "{ cat > /dev/null; exit 0; }", `{ said=$(cat); printf '%s\n' "$said" >> '`+payloads+`'; exit 0; }`, 1), 0o700)
	words, _ := json.Marshal([]string{prompt, answer})
	runNode(t, opencodePlugin(agent)+`
const [prompt, answer] = `+string(words)+`;
const parts = (text) => [{ type: "text", text }];
const user = (id, text) => plugin["chat.message"]({}, { message: { id, sessionID: "top", role: "user" }, parts: parts(text) });
const info = { id: "a", sessionID: "top", role: "assistant", time: { completed: 1 }, finish: "stop" };
const plugin = await PdmuxActivity({ client: { session: {
  get: async ({ path: { id } }) => ({ data: { id } }),
  status: async () => ({ data: {} }),
  message: async () => ({ data: { info, parts: parts(answer) } }),
  promptAsync: async ({ body }) => { await user("m2", body.parts[0].text); return { response: { ok: true } }; },
} } });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
await user("m1", prompt);
await pause(1200);
await plugin.event({ event: { type: "message.updated", properties: { info } } });
await pause(300);
`)
	said := map[string]string{}
	for line := range strings.Lines(readText(t, payloads)) {
		var message struct {
			Event     string `json:"event"`
			MessageID string `json:"messageID"`
		}
		if json.Unmarshal([]byte(line), &message) == nil && message.Event == "conversation.message" {
			said[message.MessageID] = strings.TrimSpace(line)
		}
	}
	if len(said) != 3 {
		t.Fatalf("the plugin told of %v", said)
	}
	return said
}

func TestOpencodeRecord(t *testing.T) {
	t.Run("[TC-PDCOORD-368] an answer and a text pdmux put in reach the chat's record as the plugin tells them, and move no terminal", func(t *testing.T) {
		said := opencodeSays(t, "typed", "the answer")
		for id, want := range map[string]struct{ role, text string }{"m1": {"user", "typed"}, "a": {"assistant", "the answer"}, "m2": {"user", inletText}} {
			update, ok := activity.ParseHook("opencode", []byte(said[id]))
			if !ok || (update.Conversation != "") != (id == "m1") || update.OnScreen != (id == "m1") {
				t.Errorf("%s: conversation %q, on screen %v", id, update.Conversation, update.OnScreen)
			}
			var requests []local.Request
			hookConversation(context.Background(), func(_ context.Context, _ string, r local.Request) (local.Response, error) {
				requests = append(requests, r)
				return local.Response{Code: "ok"}, nil
			}, "", "opencode", update, []byte(said[id]))
			if len(requests) != 1 || requests[0].Op != local.OpConversationReport {
				t.Errorf("%s: asked %d times", id, len(requests))
				continue
			}
			got := requests[0].Conversation
			if *got.ConversationID != "top" || got.Role != want.role || *got.Text != want.text {
				t.Errorf("%s: recorded %q as %s in %s", id, *got.Text, got.Role, *got.ConversationID)
			}
		}
	})
}

func TestOpencodeRefused(t *testing.T) {
	t.Run("[TC-PDCOORD-343] a text opencode did not take is not mistaken for the same words a person types later", func(t *testing.T) {
		for name, answer := range map[string]string{"refused": "return { response: { ok: false, status: 500 } }", "failed": `throw Error("down")`} {
			agent, said, _ := inletAgent(t, "0", local.InletPrompt{ID: "one", Conversation: "top", Text: inletText})
			payloads := agent + ".payloads"
			writeFileAt(t, agent, strings.Replace(readText(t, agent), "{ cat > /dev/null; exit 0; }", `{ said=$(cat); printf '%s\n' "$said" >> '`+payloads+`'; exit 0; }`, 1), 0o700)
			runNode(t, opencodePlugin(agent)+`
let given = "";
const plugin = await PdmuxActivity({ client: { session: {
  get: async ({ path: { id } }) => ({ data: { id } }),
  status: async () => ({ data: {} }),
  promptAsync: async ({ body }) => { given = body.parts[0].text; `+answer+`; },
} } });
const user = (id, text) => plugin["chat.message"]({}, { message: { id, sessionID: "top", role: "user" }, parts: [{ type: "text", text }] });
await user("m1", "typed");
await new Promise((done) => setTimeout(done, 1200));
await user("m2", given);
await new Promise((done) => setTimeout(done, 300));
`)
			if got := readText(t, said); got != "hook opencode one unsure\n" {
				t.Errorf("%s: said %q", name, got)
			}
			if got := strings.Count(readText(t, payloads), `"on_screen":true,`); got != 2 {
				t.Errorf("%s: %d prompts on the screen", name, got)
			}
		}
	})
}

func TestOpencodeQuestionsLeft(t *testing.T) {
	t.Run("[TC-PDCOORD-356] a question or a permission that went with its deleted session waits no more", func(t *testing.T) {
		runNode(t, opencodeTells()+`
await ask("q1", "top");
await gone("other");
told("another session deleted", "waiting:q1");
await gone("top");
told("its own", "idle");
await ask("q1", "top");
told("asked again", "waiting:q1");
await gone("top");
await send("session.status", { sessionID: "next", status: { type: "busy" } });
told("the next one works", "idle busy");
await gone("other");
told("a session that asked nothing", "");
await send("permission.asked", { id: "p", sessionID: "top" });
await gone("other");
told("permission", "waiting");
await gone("top");
told("its session deleted", "idle");
`)
	})

	t.Run("[TC-PDCOORD-356] of several questions the one in the dialog is told of, also after another one goes", func(t *testing.T) {
		runNode(t, opencodeTells()+`
await ask("q1", "s2");
await ask("q2", "s1");
told("the first by session", "waiting:q1 waiting:q2");
await send("session.status", { sessionID: "s1", status: { type: "idle" } });
told("the newest one's turn over", "waiting:q1");
await ask("q3", "s1");
await gone("s1");
told("the newest one deleted", "waiting:q3 waiting:q1");
await ask("q4", "s3");
await ask("q0", "s3");
told("ones behind it", "");
await send("question.replied", { sessionID: "s3", requestID: "q4" });
told("one behind it answered", "");
await send("question.replied", { sessionID: "s2", requestID: "q1" });
told("the first answered", "waiting:q0");
await send("question.rejected", { sessionID: "s3", requestID: "q0" });
told("none left", "busy");
`)
	})
}
