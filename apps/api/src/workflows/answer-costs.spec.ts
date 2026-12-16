import { afterEach, describe, expect, it } from "bun:test";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import type { ExecResult, MuxAsk } from "@pdmux/protocol";

import { readDecision } from "./ask-decide";
import { withQuestions, type DeskPort, type DeskResult, type DeskStep } from "./ask-desk";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { nextOutput } from "./judge-attempts";
import { runForReadKey } from "./run-redaction";
import type { StepView } from "./workflows.service";
import type { WorkflowRun } from "./workflow.entity";

/** What the AI's answers cost in a run when a step is tried again, or when its answer comes late. */
afterEach(cleanEngineRuns);

const person = { id: "owner", name: "Owner" };
const stepOf = async (f: EngineRun, run: WorkflowRun, id: string) => {
  const step = (await f.steps(run.id)).get(id);
  if (!step) throw new Error(`No step ${id}`);
  return step;
};
const cost = async (f: EngineRun, run: WorkflowRun): Promise<number | null> => (await f.service.getRun(ORG, run.id)).judgeCostUsd;
const until = async (what: () => Promise<boolean>): Promise<void> => {
  for (let tries = 0; tries < 1_000; tries++) {
    if (await what()) return;
    await Bun.sleep(2);
  }
  throw new Error("It never came");
};
const permission: MuxAsk = { kind: "permission", tool: "Bash", text: "npm test", questions: [], id: "occ-1" };

type Run = { id: string; dryRun: boolean };
/** A task step's questions, answered by a judge that costs 0.02 a time. */
function desk(output: Json | null) {
  const step: DeskStep = { id: "s1", dispatchId: null, output };
  const turns: DeskResult[] = [{ kind: "done", status: "succeeded", branch: "waiting", output: { ask: permission } }, { kind: "done", status: "succeeded", branch: "idle", output: {} }];
  const port: DeskPort<Run, DeskStep, { hostId: string }> = {
    now: () => 1_000_000,
    agentCanMatch: async () => true,
    save: async (_s, next) => { step.output = next; step.dispatchId = null; return true; },
    purpose: async () => "Make the tests pass",
    rules: async (_r, text) => ({ ok: true, text }),
    launchJudge: async () => { step.dispatchId = "exec-1"; return { kind: "wait", wakeKind: "exec", wakeKey: "exec-1" }; },
    send: async () => { step.dispatchId = "d-1"; return { kind: "wait", wakeKind: "dispatch", wakeKey: "d-1" }; },
    awaitDispatch: async () => ({ kind: "done", status: "succeeded", output: { sentAt: new Date(1_000_000).toISOString() } }),
    allowed: () => undefined,
    hasBranch: () => true,
  };
  const node = { id: "task", type: "agent.task", config: { session: "pick", text: "x", questions: { by: "ai" } }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
  const go = () => withQuestions(port, { run: { id: "r", dryRun: false }, definition: { nodes: [node], edges: [] } as unknown as WorkflowDefinition, node, step, session: { hostId: "h" }, deadline: new Date(4_600_000) }, async () => turns.shift() ?? { kind: "wait", wakeKind: "session" });
  return { step, go };
}

describe("a task that is tried again", () => {
  const task = (): Json => flow([{ id: "task", type: "agent.task", config: { session: "pick", text: "Fix it", questions: { by: "ai" } } }, { id: "pick", type: "session.pick", config: { want: "shell" } }], [["start", "pick"], ["pick", "task"]]);

  it("[TC-PDAUTO-209] the run keeps what the answers of the attempt before cost", async () => {
    const f = await engineRun();
    const run = await f.start(task());
    const failed = async (output: Json) => {
      await f.db.getRepository("workflow_steps").update({ runId: run.id, nodeId: "task" }, { status: "needs-attention", code: "TASK_FAILED", message: "x", output, wakeKind: null, wakeKey: null });
      await f.db.getRepository("workflow_runs").update({ id: run.id }, { status: "needs-attention", code: "TASK_FAILED", cleanupStatus: "none" });
    };
    await failed({ decisions: [], costUsd: 0.03 });
    expect(await cost(f, run)).toBe(0.03);
    let now = await f.run(run.id);
    await f.engine.retryStep(now, await stepOf(f, now, "task"), now.revision, person);
    // Nothing else of the attempt before stays.
    expect((await stepOf(f, run, "task")).output).toEqual({ desk: { costUsd: 0.03 } });
    expect(await cost(f, run)).toBe(0.03);

    // An attempt that ended while it still kept its questions (nobody read its output) counts too.
    await failed({ phase: "turn", desk: { costUsd: 0.05, decisions: [] } });
    now = await f.run(run.id);
    await f.engine.retryStep(now, await stepOf(f, now, "task"), now.revision, person);
    expect(await cost(f, run)).toBe(0.05);
  });

  it("[TC-PDAUTO-209] the next attempt counts on from it, and begins anew in everything else", async () => {
    const first = desk(nextOutput("agent.task", { decisions: [{ by: "ai" }], costUsd: 0.03, held: "judge" }, { at: new Date(), code: "X", message: "x" }));
    await first.go();
    first.step.output = { ...first.step.output, deskResult: { commandId: "exec-1", verdict: { ok: true, act: { kind: "allow" }, reason: "ok", costUsd: 0.02, durationMs: 1 } } };
    await first.go();
    const end = await first.go();
    expect(end.kind === "done" && end.output).toMatchObject({ costUsd: 0.05, decisions: [{ by: "ai", costUsd: 0.02 }] });
    expect(end.kind === "done" && (end.output?.decisions as unknown[]).length).toBe(1);
    // One that cost nothing, and any other step, begin empty as before.
    expect(nextOutput("agent.task", { costUsd: 0, decisions: [] }, { at: new Date(), code: null, message: null })).toBeNull();
    expect(nextOutput("host.exec", { costUsd: 0.4 }, { at: new Date(), code: null, message: null })).toBeNull();
  });
});

describe("a judge whose answer comes after the step stopped waiting for it", () => {
  const judge = flow([{ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", timeoutSec: 30, choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } }], [["start", "judge"]]);
  const said = (total_cost_usd: number): ExecResult => ({
    commandId: "c", exitCode: 0, stderr: "", truncated: false, timedOut: false, code: null, message: "",
    stdout: JSON.stringify({ ...realJudgeResult, result: "{}", structured_output: { choice: "ready", reason: "LATE-REASON" }, total_cost_usd }),
  }) as unknown as ExecResult;

  async function silent() {
    const answer: Array<(result: ExecResult) => void> = [];
    const f = await engineRun({ exec: { run: () => new Promise<ExecResult>((done) => answer.push(done)) } });
    f.held = true;
    const run = await f.start(judge);
    expect(answer).toHaveLength(1);
    f.clock.now += 10 * 60_000;
    await f.engine.sweep();
    await f.settle();
    expect(await stepOf(f, run, "judge")).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
    expect(await cost(f, run)).toBeNull();
    return { f, run, answer };
  }

  it("[TC-PDAUTO-210] counts while the step waits for a person, and after they passed over it", async () => {
    const { f, run, answer } = await silent();
    answer[0]!(said(0.04));
    await until(async () => (await cost(f, run)) === 0.04);
    const now = await f.run(run.id);
    await f.engine.skipStep(now, await stepOf(f, now, "judge"), now.revision, person);
    await f.settle();
    expect(await cost(f, run)).toBe(0.04);
  });

  it("[TC-PDAUTO-210] counts on the attempt it belongs to when a person tried the step again first, and is not used", async () => {
    const { f, run, answer } = await silent();
    const now = await f.run(run.id);
    await f.engine.retryStep(now, await stepOf(f, now, "judge"), now.revision, person);
    await f.settle();
    expect(answer).toHaveLength(2);
    answer[0]!(said(0.04));
    await until(async () => (await cost(f, run)) === 0.04);
    const step = await stepOf(f, run, "judge");
    expect(step).toMatchObject({ status: "waiting", output: { previousAttempts: [{ code: "EXEC_UNCONFIRMED", costUsd: 0.04 }] } });
    expect(JSON.stringify(step.output)).not.toContain("LATE-REASON");
    answer[1]!(said(0.02));
    f.held = false;
    await f.settle();
    expect(await stepOf(f, run, "judge")).toMatchObject({ status: "succeeded", branch: "ready" });
    expect(await cost(f, run)).toBe(0.06);
  });
});

describe("the judge of the CLI's questions, when it fails", () => {
  it("[TC-PDAUTO-211] its sentence is pdmux's own, the CLI's words stay beside it, and a read-tier key gets neither", async () => {
    const words = "CLI-WORDS: overloaded, see ~/.claude/logs";
    const verdict = readDecision({ exitCode: 1, stdout: JSON.stringify({ is_error: true, result: words, total_cost_usd: 0.04 }) }, permission);
    expect(verdict).toEqual({ ok: false, message: "The CLI ended in an error (exit code 1)", said: words, costUsd: 0.04 });
    expect(readDecision({ exitCode: 0, stdout: JSON.stringify({ is_error: true, result: words }) }, permission)).toMatchObject({ message: "The CLI reported an error", said: words });
    expect(readDecision({ exitCode: 3, stdout: JSON.stringify({ is_error: true, result: "" }) }, permission)).toEqual({ ok: false, message: "The CLI ended in an error (exit code 3)", costUsd: null });

    const asked = desk(null);
    await asked.go();
    asked.step.output = { ...asked.step.output, deskResult: { commandId: "exec-1", verdict } };
    const end = await asked.go();
    const output = end.kind === "done" ? end.output : null;
    expect(output).toMatchObject({ held: "judge-failed", costUsd: 0.04, decisions: [{ why: "judge-failed", reason: "The judge could not answer: The CLI ended in an error (exit code 1)", detail: words }] });

    const step = { id: "s", nodeId: "task", status: "succeeded", code: null, message: null, output } as unknown as StepView;
    const read = JSON.stringify(runForReadKey({ inputs: {}, steps: [step] }));
    for (const word of ["CLI-WORDS", "exit code", "0.04"]) expect(read).not.toContain(word);
  });
});
