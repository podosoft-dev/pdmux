import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import type { MuxAsk } from "@pdmux/protocol";
import { OWN_FILE_REASON } from "./ask-decide";
import { withQuestions, type DeskPort, type DeskResult, type DeskStep } from "./ask-desk";

type Run = { id: string; dryRun: boolean };
type Session = { hostId: string };
type Sent = { askId?: string; answer?: Record<string, unknown> };

const FILE = "~/.cache/pdmux-tasks/r/task-p1-a1.txt";
const WRITE: MuxAsk = { kind: "permission", tool: "Write", text: "/home/someone/.cache/pdmux-tasks/r/task-p1-a1.txt", questions: [], id: "w1" };
const BASH: MuxAsk = { kind: "permission", tool: "Bash", text: "./test.sh", questions: [], id: "b1" };
const asked = (a: MuxAsk): DeskResult => ({ kind: "done", status: "succeeded", branch: "waiting", output: { ask: a } });
const idle: DeskResult = { kind: "done", status: "succeeded", branch: "idle", output: {} };

/** A desk on one step of a task whose result file is FILE, allowed one judge call (`max: 1`). */
function harness(opts: { dryRun?: boolean; delivered?: DeskResult; resultFile?: string | null } = {}) {
  const calls: string[] = [];
  const sent: Sent[] = [];
  const audited: Array<Record<string, unknown>> = [];
  const now = 1_000_000;
  const step: DeskStep = { id: "s1", dispatchId: null, output: {} };
  let turns: DeskResult[] = [];
  const port: DeskPort<Run, DeskStep, Session> = {
    holds: async () => false,
    now: () => now,
    agentCanMatch: async () => true,
    save: async (_s, output) => { step.output = output; step.dispatchId = null; return true; },
    purpose: async () => "Make the tests pass",
    rules: async (_r, text) => ({ ok: true, text }),
    letJudgeGo: async () => { step.dispatchId = null; return step; },
    launchJudge: async () => { calls.push("judge"); step.dispatchId = "exec-1"; return { kind: "wait", wakeKind: "exec", wakeKey: "exec-1" }; },
    send: async (_r, _s, _session, _a, request) => { calls.push("send"); sent.push(request as Sent); step.dispatchId = "d-1"; return { kind: "wait", wakeKind: "dispatch", wakeKey: "d-1" }; },
    awaitDispatch: async () => opts.delivered ?? { kind: "done", status: "succeeded", output: { sentAt: new Date(now).toISOString() } },
    allowed: (_r, _s, _h, entry) => { audited.push(entry); },
    hasBranch: () => false,
    resultFile: () => (opts.resultFile === undefined ? FILE : opts.resultFile),
  };
  const node = { id: "task", type: "agent.task", config: { session: "pick", text: "x", questions: { by: "ai", max: 1 } }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
  const definition = { nodes: [node], edges: [] } as unknown as WorkflowDefinition;
  const go = () => withQuestions(port, { run: { id: "r", dryRun: opts.dryRun === true }, definition, node, step, session: { hostId: "h" }, deadline: new Date(now + 3_600_000) }, async () => turns.shift() ?? { kind: "wait", wakeKind: "session" });
  const desk = () => step.output?.desk as { judged: number; held: { why: string } | null; costUsd: number; decisions: Array<{ by: string; answer: string; reason: string; costUsd: number | null }> };
  return { calls, sent, audited, step, go, desk, queue: (...r: DeskResult[]) => (turns = r) };
}

describe("[TC-PDFLOW-678] pdmux allows the CLI's Write of the result file it named itself", () => {
  it("no judge, the exact file sent with the press, a decision by pdmux that costs nothing and is not counted", async () => {
    const h = harness();
    h.queue(asked(WRITE));
    await h.go(); // the press is sent
    expect(h.calls).toEqual(["send"]);
    expect(h.sent[0]).toEqual({ keys: [], text: "", submit: false, askId: "w1", answer: { act: "allow", resultFile: FILE } } as Sent);
    await h.go(); // delivered
    const desk = h.desk();
    expect(desk.decisions.at(-1)).toMatchObject({ by: "pdmux", answer: "allow once", reason: OWN_FILE_REASON, costUsd: null });
    expect(h.audited).toEqual([{ decision: "allow-once", subject: "Write", by: "pdmux" }]);
    expect(desk.judged).toBe(0);
    expect(desk.costUsd).toBe(0);
    // `max: 1` is still whole: the next question goes to the judge.
    h.queue(idle, asked(BASH));
    await h.go();
    await h.go();
    expect(h.calls).toContain("judge");
  });

  it("the agent refusing the path leaves it to a person", async () => {
    const h = harness({ delivered: { kind: "done", status: "failed", code: "ANSWER_PATH", message: "a link on the way" } });
    h.queue(asked(WRITE));
    await h.go();
    await h.go();
    expect(h.desk().held?.why).toBe("not-pressed");
    expect(h.desk().decisions.at(-1)?.by).toBe("held");
    expect(h.audited).toEqual([]);
  });

  it("the run page says it in both languages", () => {
    for (const language of ["en", "ko"]) {
      const catalogue = JSON.parse(readFileSync(join(__dirname, `../../../web/src/lib/i18n/catalogs/app/${language}.json`), "utf8")) as {
        workflows: { runView: { task: { ownFile: string; by: Record<string, string> } } };
      };
      expect(catalogue.workflows.runView.task.ownFile.trim().length).toBeGreaterThan(0);
      expect(catalogue.workflows.runView.task.by.pdmux).toBe("pdmux");
    }
  });
});

describe("[TC-PDFLOW-679] the rules before it stay first, and every other path goes to the judge", () => {
  it("a dry run and auto mode keep it a person's, with no judge and no press", async () => {
    for (const [opts, ask, why] of [[{ dryRun: true }, WRITE, "dry-run"], [{}, { ...WRITE, mode: "auto" }, "auto-mode"], [{}, { ...WRITE, truncated: true }, "truncated"]] as const) {
      const h = harness(opts);
      h.queue(asked(ask));
      await h.go();
      expect(h.calls).toEqual([]);
      expect(h.desk().held?.why).toBe(why);
    }
  });

  it("an Edit, another step's file, a lookalike folder, a relative path, a Bash write, or no file named: the judge", async () => {
    const cases: Array<[MuxAsk, string | null]> = [
      [{ ...WRITE, tool: "Edit", id: "e1" }, FILE],
      [{ ...WRITE, text: "/home/someone/.cache/pdmux-tasks/r/task-p0-a1.txt" }, FILE],
      [{ ...WRITE, text: "/home/someone/x.cache/pdmux-tasks/r/task-p1-a1.txt" }, FILE],
      [{ ...WRITE, text: "work/.cache/pdmux-tasks/r/task-p1-a1.txt" }, FILE],
      [{ ...BASH, text: `mkdir -p ~/.cache/pdmux-tasks/r && printf 'DONE' > ${FILE}` }, FILE],
      [WRITE, null],
    ];
    for (const [ask, resultFile] of cases) {
      const h = harness({ resultFile });
      h.queue(asked(ask));
      await h.go();
      expect([ask.tool, ask.text, h.calls]).toEqual([ask.tool, ask.text, ["judge"]]);
    }
  });
});
