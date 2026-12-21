import { describe, expect, it } from "bun:test";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import type { MuxAsk } from "@pdmux/protocol";
import { PARTIAL_FILE_REASON, PARTIAL_REASON, PARTIAL_WORDS, partialRefusal } from "./ask-decide";
import { HELD_REASON, withQuestions, type DeskPort, type DeskResult, type DeskStep } from "./ask-desk";

type Run = { id: string; dryRun: boolean };
type Session = { hostId: string };

/** A desk on a task step with the judge and the agent faked; `delivered` are the agent's answers to each press, in order. */
function harness(opts: { absent?: boolean; hookedDesk?: boolean; resultFile?: string } = {}) {
  const calls: string[] = [];
  const sent: { text: string; act: string }[] = [];
  let now = 1_000_000;
  const step: DeskStep = { id: "s1", dispatchId: null, output: {} };
  let turns: DeskResult[] = [];
  let delivered: DeskResult[] = [];
  const port: DeskPort<Run, DeskStep, Session> = {
    holds: async () => false,
    now: () => now,
    agentCanMatch: async () => true,
    save: async (_s, output) => {
      step.output = output;
      step.dispatchId = null;
      return true;
    },
    purpose: async () => "Add a multiply function",
    rules: async (_r, text) => ({ ok: true, text }),
    letJudgeGo: async () => { step.dispatchId = null; return step; },
    launchJudge: async () => {
      calls.push("judge");
      step.dispatchId = "exec-1";
      return { kind: "wait", wakeKind: "exec", wakeKey: "exec-1" };
    },
    send: async (_r, _s, _session, _action, payload) => {
      const body = payload as { text: string; answer: { act: string } };
      calls.push("send");
      sent.push({ text: body.text, act: body.answer.act });
      step.dispatchId = "d-1";
      return { kind: "wait", wakeKind: "dispatch", wakeKey: "d-1" };
    },
    awaitDispatch: async () => delivered.shift() ?? { kind: "done", status: "succeeded", output: { sentAt: new Date(now).toISOString() } },
    allowed: (_r, _s, _h, entry) => calls.push(`audit:${entry.decision}:${entry.by}`),
    hasBranch: () => false,
    hooksAbsent: async () => opts.absent === true,
    resultFile: () => opts.resultFile ?? null,
  };
  const node = { id: "task", type: "agent.task", config: { session: "pick", text: "x", questions: { by: "ai" } }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
  const definition = { nodes: [node], edges: [] } as unknown as WorkflowDefinition;
  const go = () => withQuestions(port, { run: { id: "r", dryRun: false }, definition, node, step, session: { hostId: "h" }, deadline: new Date(now + 3_600_000) }, async () => turns.shift() ?? { kind: "wait", wakeKind: "session" });
  const verdict = (act: Record<string, unknown> = { kind: "allow" }) => {
    step.output = { ...step.output, deskResult: { commandId: step.dispatchId, verdict: { ok: true, act, reason: "a test run", costUsd: 0.02, durationMs: 1 } } };
  };
  if (opts.hookedDesk) {
    step.output = { desk: { phase: "turn", ask: null, judgeUntil: null, press: null, verdict: null, judged: 1, seen: {}, refused: {}, allowedKeys: [], held: null, costUsd: 0, decisions: [{ at: new Date(now - 5000).toISOString(), kind: "permission", question: "Bash: ./test.sh", answer: "allow once", reason: "ok", by: "ai", costUsd: 0, durationMs: 1 }], since: { sentAt: now - 5100, doneAt: now - 5000, askId: "p0" } } };
  }
  type Desk = { held: { why: string } | null; noAskSince?: number | null; costUsd: number; decisions: { by: string; answer: string; reason: string; costUsd: number | null }[] };
  return { calls, sent, step, go, verdict, desk: () => step.output?.desk as Desk, at: (ms: number) => (now = 1_000_000 + ms), queue: (...r: DeskResult[]) => (turns = r), deliver: (...r: DeskResult[]) => (delivered = r) };
}

const bash = (n: number): MuxAsk => ({ kind: "permission", tool: "Bash", text: `set -e\n${"echo step\n".repeat(30)}./test.sh ${n} 🙂`, questions: [], id: `p${n}` });
const asked = (ask: MuxAsk): DeskResult => ({ kind: "done", status: "succeeded", branch: "waiting", output: { ask } });
const partial: DeskResult = { kind: "done", status: "failed", code: "ANSWER_PARTIAL", message: "The dialog shows only the end of the command; nothing but a refusal is pressed on it" };
const waitingNoAsk: DeskResult = { kind: "done", status: "succeeded", branch: "waiting", output: { ask: null } };
const running: DeskResult = { kind: "wait", wakeKind: "session" };

/** One question: the judge allows it, the agent says the dialog shows it in part. */
async function allowedInPart(h: ReturnType<typeof harness>, n: number, ask: MuxAsk = bash(n)): Promise<DeskResult> {
  h.queue(asked(ask));
  await h.go(); // the judge
  h.verdict();
  await h.go(); // the AI's allow goes to the agent
  h.deliver(partial);
  return h.go();
}

describe("[TC-PDFLOW-684] a dialog that shows a command in part: pdmux refuses it with its own words, no judge", () => {
  it("the agent's ANSWER_PARTIAL on the AI's allow: a refusal with PARTIAL_WORDS, by pdmux, at no cost", async () => {
    const h = harness();
    await allowedInPart(h, 1);
    expect(h.calls).toEqual(["judge", "send", "send"]);
    expect(h.sent.map((s) => s.act)).toEqual(["allow", "refuse"]);
    expect(h.sent[1]?.text).toBe(PARTIAL_WORDS);
    await h.go(); // the refusal went in
    const row = h.desk().decisions.at(-1);
    expect(row).toMatchObject({ by: "pdmux", reason: PARTIAL_REASON, costUsd: null });
    expect(row?.answer.startsWith("refuse: pdmux can check a command only when its question shows all of it.")).toBe(true);
    expect(h.calls.at(-1)).toBe("audit:refuse:pdmux");
    expect(h.calls.filter((c) => c === "judge")).toHaveLength(1);
  });

  it("another refusal of the agent's stays a person's, and a refusal it will not press is never retried", async () => {
    const h = harness();
    h.queue(asked(bash(1)));
    await h.go();
    h.verdict();
    await h.go();
    h.deliver({ kind: "done", status: "failed", code: "ANSWER_SUBJECT", message: "not the one" });
    await h.go();
    expect(h.desk().held?.why).toBe("not-pressed");
    expect(h.calls).toEqual(["judge", "send"]);
  });

  it("a refusal the agent answers ANSWER_PARTIAL to is a person's, never sent again", async () => {
    const h = harness();
    await allowedInPart(h, 1);
    h.deliver(partial); // the agent would not press pdmux's own refusal
    await h.go();
    expect(h.sent.map((s) => s.act)).toEqual(["allow", "refuse"]);
    expect(h.desk().held?.why).toBe("not-pressed");
  });

  it("the words fit a terminal of 80 x 24: 10 lines of 70 characters", () => {
    expect(PARTIAL_WORDS).toContain("within 10 lines of at most 70 characters");
    expect(PARTIAL_WORDS).toContain("inside the working folder");
  });
});

describe("[TC-PDFLOW-685] at most two of pdmux's refusals per step; then a person, saying why", () => {
  it("the third command shown in part goes to a person as `partial`", async () => {
    const h = harness();
    for (const n of [1, 2]) {
      await allowedInPart(h, n);
      await h.go();
    }
    expect(h.sent.filter((s) => s.act === "refuse")).toHaveLength(2);
    await allowedInPart(h, 3);
    expect(h.sent.filter((s) => s.act === "refuse")).toHaveLength(2);
    expect(h.desk().held?.why).toBe("partial");
    expect(h.desk().decisions.at(-1)).toMatchObject({ by: "held", reason: HELD_REASON.partial });
    expect(h.desk().costUsd).toBeCloseTo(0.06);
  });
});

describe("[TC-PDFLOW-689] the step's first question, read before its hook report on a host with hooks, waits for it", () => {
  it("not 'hooks are not installed' at once", async () => {
    const h = harness({ absent: false });
    h.queue(waitingNoAsk);
    const end = await h.go();
    expect({ kind: end.kind, held: h.desk()?.held?.why ?? null, rows: h.desk()?.decisions?.length ?? 0 }).toEqual({ kind: "wait", held: null, rows: 0 });
  });
});

describe("[TC-PDFLOW-690] a turn that goes on without a report ends the 10 s clock", () => {
  it("a later question waits for its own report", async () => {
    const h = harness({ hookedDesk: true });
    h.queue(waitingNoAsk);
    expect((await h.go()).kind).toBe("wait");
    h.at(2_000);
    h.queue(running); // a person answered it in the terminal before the hook's report
    await h.go();
    const clock = h.desk().noAskSince ?? null;
    h.at(60_000);
    h.queue(waitingNoAsk);
    const end = await h.go();
    expect({ clock, kind: end.kind, held: h.desk().held?.why ?? null }).toEqual({ clock: null, kind: "wait", held: null });
  });
});

describe("[TC-PDAUTO-454] a Write or an Edit its dialog shows only in part: pdmux refuses it and asks for smaller pieces", () => {
  const path = "/home/user/practice/words.txt";
  const file = (tool: "Write" | "Edit", n: number, text = path): MuxAsk => ({ kind: "permission", tool, text, questions: [], id: `f${n}` });

  it("the AI's allow is not repeated: a refusal in pdmux's own words, at no cost, and the turn goes on", async () => {
    for (const tool of ["Write", "Edit"] as const) {
      const h = harness();
      await allowedInPart(h, 1, file(tool, 1));
      expect(h.sent.map((s) => s.act)).toEqual(["allow", "refuse"]);
      expect(h.sent[1]?.text).toBe(
        "pdmux can check what you write to a file only when its question shows all of it. Do it in smaller pieces: write at most 10 lines of at most 70 characters first, then add or change the rest with the Edit tool, at most 6 lines at a time.",
      );
      h.queue(running);
      await h.go();
      expect(h.desk().held).toBeNull();
      expect(h.desk().decisions.at(-1)).toMatchObject({ by: "pdmux", reason: PARTIAL_FILE_REASON, costUsd: null });
    }
  });

  it("the piece written next to the same path is judged like any other Write", async () => {
    const h = harness();
    await allowedInPart(h, 1, file("Write", 1));
    h.queue(asked(file("Write", 2)));
    await h.go();
    h.verdict();
    await h.go();
    expect(h.sent.map((s) => s.act)).toEqual(["allow", "refuse", "allow"]);
  });

  it("commands and files are counted together, and the third goes to a person", async () => {
    const h = harness();
    await allowedInPart(h, 1);
    await h.go();
    await allowedInPart(h, 2, file("Write", 2));
    await h.go();
    await allowedInPart(h, 3, file("Edit", 3));
    expect(h.sent.filter((s) => s.act === "refuse").map((s) => s.text)).toEqual([PARTIAL_WORDS, partialRefusal(file("Write", 2), null).words]);
    expect(h.desk().held?.why).toBe("partial");
  });

  it("the step's result file, which takes no Edit, is asked for whole and shorter", async () => {
    const resultFile = "~/.pdmux/run/result.md";
    const h = harness({ resultFile });
    // pdmux allows its own file without a judge; the agent shows it in part.
    h.queue(asked(file("Write", 1, "/home/user/.pdmux/run/result.md")));
    await h.go();
    h.deliver(partial);
    await h.go();
    expect(h.calls).not.toContain("judge");
    expect(h.sent.map((s) => s.act)).toEqual(["allow", "refuse"]);
    expect(h.sent[1]?.text).toContain("This is your result file: write it again, whole, with the Write tool, in at most 10 lines of at most 70 characters.");
    expect(h.sent[1]?.text).not.toContain("Edit");
    expect(partialRefusal(file("Write", 2), resultFile).words).toContain("with the Edit tool");
  });
});
