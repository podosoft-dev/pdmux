import { afterEach, describe, expect, it } from "bun:test";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import type { ExecResult, MuxAsk } from "@pdmux/protocol";

import { readDecision } from "./ask-decide";
import { withQuestions, type DeskPort, type DeskResult, type DeskStep } from "./ask-desk";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { heldSession, stopHeldSessions, type HeldSession } from "./held-session.fixture";
import { attemptCosts, nextAttemptOutput, nextOutput, withLateCost } from "./judge-attempts";
import { runForReadKey } from "./run-redaction";
import type { StepView } from "./workflows.service";
import type { WorkflowRun } from "./workflow.entity";

/** What the AI's answers cost in a run when a step is tried again, or when its answer comes late. */
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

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
    holds: async () => false,
    now: () => 1_000_000,
    agentCanMatch: async () => true,
    save: async (_s, next) => { step.output = next; step.dispatchId = null; return true; },
    purpose: async () => "Make the tests pass",
    rules: async (_r, text) => ({ ok: true, text }),
    letJudgeGo: async () => { step.dispatchId = null; return step; },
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
    expect(nextOutput("http.request", { costUsd: 0.4 }, { at: new Date(), code: null, message: null })).toBeNull();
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

describe("the AI's answers to the CLI's questions, in every step that has them", () => {
  const questions = { by: "ai" };
  const asks = (node: Json): Json => flow([{ id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } }, { id: "first", type: "agent.prompt", config: { text: "Make the tests pass" } }, node], node.type === "agent.task" ? [["start", "pick"], ["pick", "task"]] : [["start", "pick"], ["pick", "first"], ["first", "turn"]]);
  const says = (total_cost_usd: number): ExecResult => ({
    commandId: "c", exitCode: 0, stderr: "", truncated: false, timedOut: false, code: null, message: "",
    stdout: JSON.stringify({ ...realJudgeResult, result: "{}", structured_output: { decision: "allow-once", reason: "The tests are the task" }, total_cost_usd }),
  }) as unknown as ExecResult;

  /** A run whose CLI asks for a permission, with the AI that is to answer still thinking. */
  async function asking(node: Json): Promise<{ h: HeldSession; run: WorkflowRun; answer: Array<(result: ExecResult) => void> }> {
    const answer: Array<(result: ExecResult) => void> = [];
    const h = await heldSession({ exec: { run: () => new Promise<ExecResult>((done) => answer.push(done)) } });
    h.held = true;
    const raw = asks(node);
    const run = await h.start(node.type === "agent.task" ? { ...raw, nodes: (raw.nodes as Json[]).filter((each) => each.id !== "first") } : raw);
    h.clock.now += 1_000;
    await h.beat({ state: "busy", since: h.seconds() });
    h.clock.now += 1_000;
    await h.beat({ state: "waiting", since: h.seconds(), ask: permission });
    expect(answer).toHaveLength(1);
    return { h, run, answer };
  }
  const costs = async (h: HeldSession, run: WorkflowRun, expected: number): Promise<void> => {
    await until(async () => (await cost(h, run)) !== null);
    expect(await cost(h, run)).toBe(expected);
  };

  it("[TC-PDAUTO-238] a wait's count while it goes on, when it ends, and when it is tried again", async () => {
    const { h, run, answer } = await asking({ id: "turn", type: "agent.wait", config: { questions } });
    answer[0]!(says(0.04));
    await costs(h, run, 0.04);
    h.held = false;
    h.clock.now += 3_000;
    await h.settleAll();
    await h.turnEnds({ ask: undefined });
    const step = await stepOf(h, run, "turn");
    expect(step).toMatchObject({ status: "succeeded", branch: "idle", output: { costUsd: 0.04, decisions: [{ by: "ai" }] } });
    expect(await cost(h, run)).toBe(0.04);
    expect(nextOutput("agent.wait", step.output, { at: new Date(), code: "X", message: "x" })).toEqual({ desk: { costUsd: 0.04 } });
    expect(nextOutput("agent.wait", { state: "idle" }, { at: new Date(), code: "X", message: "x" })).toBeNull();
  });

  for (const node of [{ id: "task", type: "agent.task", config: { text: "Make the tests pass", questions } }, { id: "turn", type: "agent.wait", config: { questions } }]) {
    it(`[TC-PDAUTO-238] an ${node.type} counts an answer that came after it had given the question to a person`, async () => {
      const { h, run, answer } = await asking(node);
      h.clock.now += 10 * 60_000;
      await h.engine.sweep();
      await h.beat({});
      const before = await stepOf(h, run, node.id);
      expect(before).toMatchObject({ status: "waiting", output: { desk: { decisions: [{ by: "held", why: "judge-failed" }], costUsd: 0 } } });
      expect(await cost(h, run)).toBeNull();
      answer[0]!(says(0.04));
      await costs(h, run, 0.04);
      // The answer itself came too late to be used.
      expect((await stepOf(h, run, node.id)).output).toMatchObject({ desk: { decisions: [{ by: "held", why: "judge-failed" }] } });
      h.held = false;
      await h.turnEnds({ ask: undefined });
      expect(await stepOf(h, run, node.id)).toMatchObject({ status: "succeeded", output: { costUsd: 0.04 } });
      expect(await cost(h, run)).toBe(0.04);
    });
  }

  it("[TC-PDAUTO-238] one that came after the step had ended counts too, whether it was cancelled meanwhile or done", async () => {
    const open = await asking({ id: "task", type: "agent.task", config: { text: "Make the tests pass", questions } });
    await open.h.service.cancelRun(ORG, open.run.id, { id: "owner", name: "Owner", canManage: true });
    await open.h.settleAll();
    expect(await open.h.run(open.run.id)).toMatchObject({ status: "cancelled" });
    open.answer[0]!(says(0.04));
    await costs(open.h, open.run, 0.04);

    const { h, run, answer } = await asking({ id: "task", type: "agent.task", config: { text: "Make the tests pass", questions } });
    h.clock.now += 10 * 60_000;
    await h.engine.sweep();
    await h.beat({});
    await h.turnEnds({ ask: undefined });
    expect(await stepOf(h, run, "task")).toMatchObject({ status: "succeeded", output: { costUsd: 0 } });
    answer[0]!(says(0.05));
    await costs(h, run, 0.05);
  });

  it("[TC-PDAUTO-238] a late answer waits for the loop that holds its step, which writes the whole output", async () => {
    const { h, run, answer } = await asking({ id: "task", type: "agent.task", config: { text: "Make the tests pass", questions } });
    h.clock.now += 10 * 60_000;
    await h.engine.sweep();
    await h.beat({});
    const steps = h.db.getRepository("workflow_steps");
    const held = await stepOf(h, run, "task");
    await steps.update({ id: held.id }, { status: "running", updatedAt: held.updatedAt });
    answer[0]!(says(0.04));
    await Bun.sleep(30);
    await steps.update({ id: held.id }, { status: "waiting", output: held.output as never, updatedAt: held.updatedAt });
    await costs(h, run, 0.04);
  });
});

describe("a judge that asks several times", () => {
  it("[TC-PDAUTO-238] its answer that came late counts beside the ones it had, whether a person tried it again or not", async () => {
    const choices = [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }];
    const says = (total_cost_usd: number) => ({ commandId: "c", exitCode: 0, stdout: JSON.stringify({ ...realJudgeResult, total_cost_usd, result: "{}", structured_output: { choice: "ready", reason: "Yes" } }), stderr: "", truncated: false, timedOut: false, code: null, message: "" }) as unknown as ExecResult;
    for (const again of [false, true]) {
      const answer: Array<(result: ExecResult) => void> = [];
      const f = await engineRun({ exec: { run: () => new Promise<ExecResult>((done) => answer.push(done)) } });
      f.held = true;
      const run = await f.start(flow([{ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", votes: 3, undecided: "hold", choices } }], [["start", "judge"]]));
      answer[0]!(says(0.04));
      await until(async () => { await f.settle(); return answer.length === 2; });
      f.clock.now += 60 * 60_000;
      await f.engine.sweep();
      await f.settle();
      expect(await stepOf(f, run, "judge")).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED", output: { votes: [{ choice: "ready" }] } });
      expect(await cost(f, run)).toBe(0.04);
      if (again) {
        const now = await f.run(run.id);
        await f.engine.retryStep(now, await stepOf(f, now, "judge"), now.revision, person);
        await f.settle();
        expect(answer).toHaveLength(3);
      }
      answer[1]!(says(0.03));
      await until(async () => (await cost(f, run)) !== 0.04);
      expect(await cost(f, run)).toBe(0.07);
      // On the attempt it belongs to, with the answers that one had.
      if (again) expect((await stepOf(f, run, "judge")).output?.previousAttempts).toMatchObject([{ code: "EXEC_UNCONFIRMED", votes: [{ choice: "ready" }], costUsd: 0.07 }]);
    }
  });
});

describe("a judge that was tried more often than its step keeps", () => {
  it("[TC-PDAUTO-238] counts every attempt, the ones no longer listed too", async () => {
    let output: Json = {};
    for (let attempt = 1; attempt <= 14; attempt++) output = nextAttemptOutput({ ...output, costUsd: 0.01 * attempt }, { at: new Date(attempt), code: "JUDGE_FAILED", message: "x" });
    expect(output.previousAttempts).toHaveLength(10);
    const total = (of: Json): number => attemptCosts(of).reduce<number>((all, one) => all + (typeof one === "number" ? one : 0), 0);
    expect(total(output)).toBeCloseTo(1.05, 9);
    // The attempt whose answer is still to come was dropped from the list meanwhile: its cost is not.
    expect(total(withLateCost(output, "gone", 0.5))).toBeCloseTo(1.55, 9);

    const f = await engineRun();
    f.answers.set("claude", { exitCode: 1, stdout: JSON.stringify({ ...realJudgeResult, is_error: true, total_cost_usd: 0.01 }) });
    const run = await f.start(flow([{ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } }], [["start", "judge"]]));
    for (let again = 0; again < 12; again++) {
      const now = await f.run(run.id);
      await f.engine.retryStep(now, await stepOf(f, now, "judge"), now.revision, person);
      await f.settle();
    }
    const step = await stepOf(f, run, "judge");
    expect([step.attempt, (step.output?.previousAttempts as unknown[]).length]).toEqual([12, 10]);
    expect(await cost(f, run)).toBe(0.13);
    expect(runForReadKey({ inputs: {}, steps: [{ ...step } as unknown as StepView] }).steps[0]?.output).toBeNull();
    // A run and twelve retries through the engine. Measured: 0.9-1.3 s alone, 5.1 s while the API suite ran in three shards
    // beside lint and the web tests (past the 5 s default). The limit leaves room for a busier machine; it does not mean the runs may hang.
  }, 30_000);
});
