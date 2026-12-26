//go:build linux || darwin

package cli

import (
	"strings"
	"testing"
)

// inletEngine is what of Claude Code the mod meets, as measured with 2.1.358: a submit waits for
// the main conversation and then enters whichever is open, a stop empties the queue, the word on
// what the session does comes late, and the mod's own submit raises no `prompt.submit` for it.
const inletEngine = `
const handlers = {};
register((name, handler) => { if (handlers[name]) throw Error(name + " twice"); handlers[name] = handler; });
let now = 1_000_000;
Date.now = () => now;
const settle = () => new Promise((done) => setTimeout(done, 5));
const said = {}, entered = [];
const main = { id: "talk", status: "idle", work: undefined, stopped: false, turns: 0 };
const raise = (name, event, core) => (handlers[name] ? handlers[name]($, Object.freeze(event), core) : core(event));
// One thing at a time: what comes meanwhile waits for the end of it.
const waiting = [];
const idle = () => new Promise((done) => (main.work ? waiting.push(done) : done(true)));
const end = () => { main.work = undefined; waiting.shift()?.(true); };
// A prompt's last steps; its turn runs until endTurn.
const begin = async (text) => {
  const { block } = await raise("classic.UserPromptSubmit", { prompt: text, session_id: main.id }, async () => ({}));
  if (block) { end(); return { drop: block }; }
  entered.push(main.id + ": " + text);
  const turnId = "turn " + ++main.turns;
  main.work = turnId;
  await raise("turn.start", { text, turnId }, async () => ({ turnId }));
  return { text };
};
const endTurn = async (reason = "answer") => {
  await raise("turn.complete", { turnId: main.work, reason, isAborted: reason === "aborted" }, async () => ({ text: "" }));
  main.status = "idle";
  end();
  await settle();
};
const person = (text, beneath = async () => {}) => {
  main.stopped = false;
  return raise("prompt.submit", { text, origin: { kind: "composer" } }, async () => {
    main.work = "a prompt";
    await beneath();
    return begin(text);
  });
};
const agent = (name, agentId) => raise(name, { text: "", turnId: "turn of " + agentId, agentId }, async () => ({}));
let print;
const $ = {
  session: { id: async () => main.id, info: async () => ({ state: { status: main.status } }) },
  process: {
    run: async ([, , , , id, outcome]) => { said[id] = outcome; },
    spawn: () => Object.assign((async function* () {
      for (;;) yield { stream: "stdout", text: await new Promise((done) => { print = done; }) };
    })(), { result: new Promise(() => {}) }),
  },
  clock: { sleep: () => new Promise(() => {}) },
  prompt: { submit: async ({ text, asUser }) => {
    if (!asUser) throw Error("not as the person's");
    if (main.stopped) return { drop: "the session was stopped" };
    if (!(await idle())) return { drop: "removed from the queue" };
    main.work = "a prompt";
    return begin(text);
  } },
};
let count = 0;
// Gives a text for the conversation, and is what the mod said of it by then, or "waits".
const give = async (text, conversation = "talk") => {
  const id = "p" + ++count;
  print(JSON.stringify({ id, conversation, text }) + "\n");
  await settle();
  return said[id] ?? "waits";
};
const is = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) { console.log(what + ": " + JSON.stringify(got) + ", want " + JSON.stringify(want)); process.exit(1); }
};
await raise("session.start", { isInteractive: true }, async () => ({ cwd: "/" }));
await settle();
`

func TestInletModTurn(t *testing.T) {
	for name, scene := range map[string]string{
		"a text that comes in a turn is not submitted, then or later, and one after the turn is": `
await person("long");
main.status = "busy";
is("in the turn", await give("early"), "later");
main.status = "idle"; // its word is late, or a report of the turn before
is("in the turn, called idle", await give("early"), "later");
await endTurn();
is("entered", entered, ["talk: long"]);
is("after the turn", await give("words"), "taken");
is("entered", entered, ["talk: long", "talk: words"]);
is("in the turn it began", await give("more"), "later");
`,
		"a text that comes while the person's prompt goes in is not submitted": `
let let_go;
const sent = person("long", () => new Promise((done) => { let_go = done; }));
await settle();
is("behind the person's Enter", await give("early"), "later");
let_go();
is("the person's prompt", await sent, { text: "long" });
await endTurn();
is("entered", entered, ["talk: long"]);
is("after the turn", await give("words"), "taken");
`,
		"a turn that was stopped or failed is over": `
for (const reason of ["aborted", "error", "refusal"]) {
  await person("long");
  await endTurn(reason);
  is("after " + reason, await give("words"), "taken");
  await endTurn();
}
await person("long");
main.stopped = true;
await endTurn("aborted");
is("until the person writes", await give("words"), "later");
`,
		"a command holds a text back until it is done, also one that fails": `
for (const failure of [undefined, Error("cancelled")]) {
  let done;
  main.status = "busy";
  const ran = raise("command.run", { command: "compact", args: "" }, () => new Promise((yes, no) => { done = () => (failure ? no(failure) : yes({ ref: 1 })); }));
  is("in it", await give("early"), "later");
  done();
  is("its result", await ran.catch((error) => error.message), failure ? "cancelled" : { ref: 1 });
  main.status = "idle";
  is("after it", await give("words"), "taken");
  await endTurn();
}
is("entered", entered, ["talk: words", "talk: words"]);
`,
		"the turns of agents in the background neither hold a text back nor let one in": `
await agent("turn.start", "one");
main.status = "busy";
is("beside an agent", await give("words"), "taken");
await agent("turn.complete", "one");
is("in the main turn", await give("early"), "later");
await endTurn();
`,
		"a turn whose end never came holds nothing back once the session is idle": `
await raise("turn.start", { text: "", turnId: "lost" }, async () => ({}));
main.status = "busy";
now += 60_000;
is("at work", await give("early"), "later");
main.status = "idle";
is("idle", await give("words"), "taken");
`,
		"a text that waits inside Claude Code does not enter another conversation": `
main.work = "a shell command"; // nothing tells of it
is("behind it", await give("words"), "waits");
is("the same once more", await give("words"), "later");
main.id = "next";
end();
await settle();
is("what became of it", said.p1, "later");
is("then", await give("words"), "gone");
is("the person's own", await person("words"), { text: "words" });
is("entered", entered, ["next: words"]);
`,
	} {
		t.Run("[TC-PDCOORD-341] "+name, func(t *testing.T) {
			if out := runNode(t, inletMod([]string{"/no/agent"})+inletEngine+scene+"\nconsole.log('done');\nprocess.exit(0);\n"); strings.TrimSpace(out) != "done" {
				t.Error(out)
			}
		})
	}
}
