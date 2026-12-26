package cli

import (
	"fmt"
	"strings"
)

// hookInletEvent stands, in the lists of what the agent's own folder answers, for the mod that
// gives Claude Code a person's words from pdmux's chat (hook_inlet.go). It is no event of Claude
// Code's and is never written as one: it is the `modules` line of the folder's hooks file.
//
// ⚠ BY VERSION ONLY. The file itself is in every folder and does nothing unless named there.
const (
	hookInletEvent = "(takes prompts)"
	// hookInletSince is the oldest version it was run with.
	hookInletSince = "2.1.333"
)

// inletCommand becomes the first of the agent files that is here. With none here it ends well,
// and the mod does not try again.
func inletCommand(binaries []string) string {
	var out strings.Builder
	for _, binary := range binaries {
		quoted := shellQuote(binary)
		fmt.Fprintf(&out, `[ -x %s ] && exec %s hook claude %s "$@"; `, quoted, quoted, hookInletWord)
	}
	return out.String() + "exit 0"
}

// inletMod is the mod (hooks/inlet.js): it starts the helper beside the session, submits each
// text as the person's, and says what became of it.
//
// ⚠ ONLY WHAT ITS OWN HELPER PRINTS IS SUBMITTED. No note, no tool result and no other hook has
// a way into it.
//
// ⚠ NOTHING IS SUBMITTED WHILE THE MAIN CONVERSATION IS AT WORK. The submit would wait inside
// Claude Code until it is done: nobody can take the text back there, and a `/clear` typed
// meanwhile goes first, so the text entered the next conversation. The mod hears what the main
// conversation is on. The session's own word does not tell: `busy` is also a background agent,
// and it comes late (0.2 s). Its `idle` only opens again, after 5 s, what an end that never came
// would keep shut. Nothing tells of a `!` command: a text given meanwhile waits for its end.
//
// Measured with 2.1.358: submit resolves with `text` when the prompt is in, and with `drop` when
// a person stopped the session and has not written since, or a hook refused it; it waits while a
// turn, a command or a dialog is there. The text of a rejected one (it starts with `/`) never
// went in, but an unknown error is not read as that. The mod's own submit does not pass its
// `prompt.submit` hook; it passes `classic.UserPromptSubmit`, the last step before it is in.
func inletMod(binaries []string) string {
	return `// Gives this session what its person wrote in pdmux's chat, as their own prompt.
// Written by pdmux-agent; take it out with: pdmux-agent hooks uninstall
const helper = (...args) => ["/bin/sh", "-c", ` + string(compactJSON(inletCommand(binaries))) + `, "pdmux", ...args];

// What the main conversation is on: prompts and commands on their way in, and its turn.
let entering = 0;
let turn;
let since = 0;
// The text being submitted, and the conversation it is for.
let given;

const enter = async ($, event, next) => {
  entering++;
  since = Date.now();
  try {
    return await next(event);
  } finally {
    entering--;
  }
};

export const register = (on) => {
  on("prompt.submit", enter);
  on("command.run", enter);
  on("turn.start", ($, event, next) => {
    if (event.agentId === undefined) {
      turn = event.turnId;
      since = Date.now();
    }
    return next(event);
  });
  on("turn.complete", ($, event, next) => {
    if (event.turnId === turn) turn = undefined;
    return next(event);
  });
  on("classic.UserPromptSubmit", ($, event, next) =>
    given && event.prompt === given.text && event.session_id !== given.conversation
      ? { block: "This was written in pdmux for the conversation before." }
      : next(event));
  on("session.start", async ($, event, next) => {
    const started = await next(event);
    if (!event.isInteractive) return started;
    const say = (id, outcome) => $.process.run(helper(id, outcome)).catch(() => {});
    const give = async ({ id, conversation, text }) => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
      const mine = { text, conversation };
      let outcome = "later";
      try {
        const status = (await $.session.info()).state?.status;
        const here = (await $.session.id()) === conversation;
        // Nothing is awaited from here to the submit.
        const free = (!entering && !turn) || (status === "idle" && Date.now() - since > 5000);
        if (!here) outcome = "gone";
        else if (free && !given && status !== "waiting") {
          outcome = "unsure";
          given = mine;
          const done = await $.prompt.submit({ text, asUser: true });
          if (typeof done?.text === "string") outcome = "taken";
          else if (done?.drop) outcome = "later";
        }
      } catch {}
      if (given === mine) given = undefined;
      await say(id, outcome);
    };
    void (async () => {
      for (let wait = 1000; ; wait = Math.min(wait * 2, 60000)) {
        const began = Date.now();
        try {
          const child = $.process.spawn({ argv: helper() });
          let rest = "";
          for await (const { stream, text } of child) {
            if (stream !== "stdout") continue;
            rest += text;
            for (let at; (at = rest.indexOf("\n")) >= 0; ) {
              const line = rest.slice(0, at);
              rest = rest.slice(at + 1);
              if (line) void give(JSON.parse(line));
            }
          }
          if ((await child.result).code === 0) return;
        } catch {}
        if (Date.now() - began > 60000) wait = 1000;
        await $.clock.sleep(wait);
      }
    })().catch(() => {});
    return started;
  });
};
`
}
