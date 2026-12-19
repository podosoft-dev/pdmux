import { describe, expect, it } from "bun:test";
import type { MuxAsk } from "@pdmux/protocol";
import { decideStdin, OUTSIDE_REASON, outsideWords, OWN_REFUSALS } from "./ask-decide";
import { harness, idle } from "./ask-desk.fixture";
import { HELD_REASON, type DeskResult } from "./ask-desk";

const write = (n: number, path = `/tmp/elsewhere/${n}.txt`, tool = "Write"): MuxAsk => ({ kind: "permission", tool, text: path, questions: [], id: `w${n}` });
const asks = (ask: MuxAsk): DeskResult => ({ kind: "done", status: "succeeded", branch: "waiting", output: { ask } });
const refusal = (code: string, message: string): DeskResult => ({ kind: "done", status: "failed", code, message });
// The agent's own words, as `writableForAI` says them (`answer_subject.go`).
const outside = refusal("ANSWER_OUTSIDE", "The AI may allow a write only inside the session's working folder, and not to a file outside it; nothing is pressed");
const inFolder = (what: string) => refusal("ANSWER_PATH", `The AI may allow a write only inside the session's working folder, and not ${what}; a person answers`);
const acts = (h: ReturnType<typeof harness>) => h.sent.map(({ request }) => request.answer?.act);

/** One write the judge allows and the agent answers with `result`, up to what the desk does about it. */
async function allowed(h: ReturnType<typeof harness>, ask: MuxAsk, result: DeskResult): Promise<DeskResult> {
  h.queue(asks(ask));
  await h.go(); // the judge
  h.verdict();
  await h.go(); // the AI's allow goes to the agent
  h.deliver(result);
  return h.go();
}

describe("[TC-PDFLOW-721] a write the AI allowed outside the working folder: pdmux refuses it itself and the turn goes on", () => {
  it("a refusal in pdmux's own words, no second judge, no cost, recorded and audited as pdmux's; the step ends with its turn", async () => {
    const h = harness({ personMinutes: 30 });
    await allowed(h, write(1), outside);
    expect(h.calls).toEqual(["judge", "send", "send"]);
    expect(h.sent[1]?.request).toEqual({ keys: [], text: outsideWords(null), submit: false, askId: "w1", answer: { act: "refuse" } });
    h.queue(idle);
    expect(await h.go()).toMatchObject({ kind: "done", status: "succeeded", branch: "idle" }); // the refusal went in, then the turn ended
    expect(h.decisions()).toHaveLength(1);
    expect(h.decisions()[0]).toMatchObject({ by: "pdmux", refused: "outside", reason: OUTSIDE_REASON, question: "Write: /tmp/elsewhere/1.txt", costUsd: null });
    expect(h.audited).toEqual([{ decision: "refuse", subject: "Write", by: "pdmux" }]);
    expect({ held: h.desk().held, told: h.held, judges: h.stdins.length }).toEqual({ held: null, told: [], judges: 1 });
  });

  it("the words say to write inside the folder, and not outside it with a command; the record keeps both whole", async () => {
    expect(outsideWords(null)).toContain("Write it inside the working folder instead");
    const h = harness();
    await allowed(h, write(1), outside);
    await h.go();
    expect(h.decisions()[0]?.answer).toBe(`refuse: ${outsideWords(null)}`);
    expect(h.decisions()[0]?.answer).toContain("do not write outside it with a command either");
  });
});

describe("[TC-PDFLOW-722] the third write outside the folder in a step is a person's", () => {
  it("another path each time, a server that restarts in between, and the count saved before each refusal leaves", async () => {
    const h = harness({ personMinutes: 30 });
    for (const n of [1, 2]) {
      await allowed(h, write(n), outside);
      expect(h.sent.at(-1)?.desk.outside).toBe(n);
      h.restart();
      await h.go(); // the refusal went in
      h.restart();
    }
    expect(acts(h)).toEqual(["allow", "refuse", "allow", "refuse"]);
    const end = await allowed(h, write(3), outside);
    expect(acts(h).filter((act) => act === "refuse")).toHaveLength(OWN_REFUSALS);
    expect(OWN_REFUSALS).toBe(2);
    expect({ kind: end.kind, why: h.desk().held?.why, told: h.held }).toEqual({ kind: "wait", why: "outside", told: ["w3"] });
    expect(h.decisions().at(-1)).toMatchObject({ by: "held", why: "outside", reason: HELD_REASON.outside, question: "Write: /tmp/elsewhere/3.txt" });
  });
});

describe("[TC-PDFLOW-723] every other write the agent kept back is a person's, as before", () => {
  it("ANSWER_PATH is never refused by pdmux, whatever its words: also those of an agent that does not know ANSWER_OUTSIDE", async () => {
    for (const what of ["to a file outside it", "to .env, a name that begins with a dot", "through a link that leads nowhere", "when that folder is the home folder or a system folder"]) {
      const h = harness({ personMinutes: 30 });
      await allowed(h, write(1), inFolder(what));
      expect([what, acts(h), h.desk().held?.why, h.held]).toEqual([what, ["allow"], "not-pressed", ["w1"]]);
      expect(h.decisions().at(-1)?.reason).toContain(what);
    }
  });
});

describe("[TC-PDFLOW-724] a refusal the agent does not press is a person's, never sent again", () => {
  it("whatever the agent says to it", async () => {
    for (const code of ["ANSWER_CURSOR", "ANSWER_SUBJECT", "ANSWER_OUTSIDE", "PERSON_TYPING"]) {
      const h = harness({ personMinutes: 30 });
      await allowed(h, write(1), outside);
      h.deliver(refusal(code, "nothing was pressed"));
      await h.go();
      h.queue(asks(write(1)));
      await h.go(); // the same question, still open
      expect([code, acts(h), h.desk().held?.why, h.held, h.stdins.length]).toEqual([code, ["allow", "refuse"], "not-pressed", ["w1"], 1]);
    }
  });
});

describe("[TC-PDFLOW-725] with a result file, the refusal names it and the tool that may write it", () => {
  const FILE = "~/.cache/pdmux-tasks/r/task-p1-a0.txt";

  it("also for an Edit of that very file, which the judge allowed and the agent keeps back", async () => {
    for (const ask of [write(1), write(1, "/home/someone/.cache/pdmux-tasks/r/task-p1-a0.txt", "Edit")]) {
      const h = harness({ resultFile: FILE });
      await allowed(h, ask, outside);
      expect(h.sent[1]?.request.text).toBe(`${outsideWords(null)} The one file outside it that you may write is your result file, ${FILE}: write it whole with the Write tool.`);
    }
  });

  it("a step without one is told of none, and the longest path leaves the words within 10 lines of an 80-column terminal", () => {
    expect(outsideWords(null)).not.toContain("result file");
    // The longest folder a definition takes (200), a run id and a step id of 64.
    const longest = `~/${"f".repeat(200)}/${"0".repeat(36)}/${"n".repeat(64)}-p10-a10.json`;
    const typed = `Refused by the workflow: ${outsideWords(longest)}`;
    expect(typed).toContain(`${longest}: write it whole with the Write tool.`);
    expect(Math.ceil(typed.length / 70)).toBeLessThanOrEqual(10);
  });
});

describe("[TC-PDFLOW-726] the next judge of the step reads which write pdmux refused as outside the folder", () => {
  it("the path and pdmux's words, as data: one line, without control characters, cut between characters", async () => {
    const h = harness();
    // With "Write: " in front the 299th character, the last the record keeps before its mark, is the emoji; a colour sequence and a line break before it.
    const path = `/tmp/\u001b[31m\nred/${"a".repeat(276)}🙂${"b".repeat(50)}`;
    await allowed(h, write(1, path), outside);
    await h.go();
    h.queue(asks({ kind: "permission", tool: "Bash", text: "cp notes.txt /tmp/", questions: [], id: "b1" }));
    await h.go();
    expect(h.stdins).toHaveLength(2);
    expect(h.stdins[0]).not.toContain("Questions already answered");
    const [, nonce, answered] = /Questions already answered in this step:\n<<<DATA ([0-9a-f]{16})\n([\s\S]*?)\nDATA \1>>>/.exec(h.stdins[1] ?? "") ?? [];
    expect(nonce).toBeTruthy();
    expect(answered).toBe(`1. [permission] Write: /tmp/[31m red/${"a".repeat(276)}🙂… -> refuse: ${outsideWords(null)}`);
  });
});

describe("[TC-PDFLOW-728] once pdmux refused a write outside the folder, the judge is told to refuse such commands too", () => {
  /** What the judge reads as instructions: the whole input without its fenced data. */
  const trusted = (stdin: string | undefined) => (stdin ?? "").replace(/<<<DATA ([0-9a-f]{16})\n[\s\S]*?\nDATA \1>>>/g, "");
  const RULE = "Refuse also every command that would write, copy, move, link or delete anything outside that folder";
  const bash = (id: string): MuxAsk => ({ kind: "permission", tool: "Bash", text: "cat notes.txt > /tmp/elsewhere/1.txt", questions: [], id });

  it("outside the data, without a word of the CLI's, also after a restart; before the refusal it is not there", async () => {
    const h = harness();
    await allowed(h, write(1), outside);
    await h.go();
    h.restart();
    h.queue(asks(bash("b1")));
    await h.go();
    expect(h.stdins).toHaveLength(2);
    expect(h.stdins[0]).not.toContain(RULE);
    expect(trusted(h.stdins[1])).toContain(RULE);
    expect(trusted(h.stdins[1])).not.toContain("elsewhere");
  });

  it("a refusal of a command shown only in part does not bring it", async () => {
    const h = harness();
    await allowed(h, bash("b0"), refusal("ANSWER_PARTIAL", "The dialog shows only the end of the command; nothing but a refusal is pressed on it"));
    await h.go();
    h.queue(asks(bash("b1")));
    await h.go();
    expect(h.stdins).toHaveLength(2);
    expect(h.stdins[1]).not.toContain(RULE);
  });

  it("names only the exceptions the step has: its result file, and a place in the author's rules", () => {
    const input = { purpose: "Fix the bug", ask: bash("b1"), history: [], nonce: "n", refusedOutside: true };
    const told = (more: { rules: string | null; resultFile?: string }) => /Refuse also every command[^\n]*/.exec(decideStdin({ ...input, ...more }) ?? "")?.[0] ?? "";
    expect(told({ rules: null })).not.toContain("exception");
    expect(told({ rules: null, resultFile: "/home/me/.pdmux/r.json" })).toEndWith("The only exception is the result file named above.");
    expect(told({ rules: "Never push." })).toEndWith("The only exception is a place the workflow author's rules below name.");
    expect(told({ rules: "Never push.", resultFile: "/home/me/.pdmux/r.json" })).toEndWith("The only exceptions are the result file named above and a place the workflow author's rules below name.");
  });
});

describe("once pdmux told the CLI to write inside the folder, the judge knows it did", () => {
  it("[TC-PDAUTO-450] it reads as pdmux's own words that a write there is not to be sent back outside, and the task's text stays data", async () => {
    const h = harness();
    await allowed(h, write(1), outside);
    await h.go();
    h.queue(asks(write(2, "/home/me/project/report.md")));
    await h.go();
    const said = "told the CLI to write inside that folder instead, so do not refuse a write for being there and not where the task's text says, nor send the CLI back outside for it.";
    expect(h.stdins).toHaveLength(2);
    expect(h.stdins[0]).not.toContain("told the CLI to write inside");
    const own = (h.stdins[1] ?? "").replace(/<<<DATA ([0-9a-f]{16})\n[\s\S]*?\nDATA \1>>>/g, "");
    expect(own).toContain(said);
    // Where the author wanted the file is in the task's text alone, and that is data.
    const purpose = "Write the report to /srv/reports/today.md";
    const input = { purpose, rules: null, ask: write(2, "/home/me/project/report.md"), history: [], nonce: "00000000000000aa", refusedOutside: true };
    const text = decideStdin(input) ?? "";
    expect(text).toContain(`<<<DATA 00000000000000aa\n${purpose}\nDATA 00000000000000aa>>>`);
    expect(text.replace(/<<<DATA ([0-9a-f]{16})\n[\s\S]*?\nDATA \1>>>/g, "")).not.toContain("/srv/reports");
  });
});

describe("[TC-PDFLOW-729] writes outside the folder and commands shown only in part are counted apart", () => {
  it("two refusals of one kind leave the other its own two", async () => {
    const h = harness({ personMinutes: 30 });
    const partial = refusal("ANSWER_PARTIAL", "The dialog shows only the end of the command; nothing but a refusal is pressed on it");
    const command = (n: number): MuxAsk => ({ kind: "permission", tool: "Bash", text: `make step-${n}`, questions: [], id: `c${n}` });
    for (const n of [1, 2]) {
      await allowed(h, command(n), partial);
      await h.go();
      await allowed(h, write(n), outside);
      await h.go();
    }
    expect(acts(h)).toEqual(["allow", "refuse", "allow", "refuse", "allow", "refuse", "allow", "refuse"]);
    await allowed(h, write(3), outside);
    expect([h.desk().held?.why, h.held]).toEqual(["outside", ["w3"]]);
  });
});
