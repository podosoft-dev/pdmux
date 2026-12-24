import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, engineRun } from "./engine-run.fixture";
import { engineFlow, engineHarness, HOST, ORG, OWNER, type EngineHarness } from "./engine.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { dropSchema } from "./issue-flow.fixture";
import { WorkflowStep } from "./workflow.entity";

/** A judge that asks several times, one answer after another on one step. */

setDefaultTimeout(20_000);
type Json = Record<string, unknown>;

const COST = realJudgeResult.total_cost_usd;
const TOOK = realJudgeResult.duration_ms;
const READY = { id: "ready", description: "Go on" };
const HOLD = { id: "hold", description: "Stop" };
const LATER = { id: "later", description: "Ask again next week" };
const all = { votes: 3, undecided: "hold", choices: [{ ...READY, unanimous: true }, HOLD] };
const most = { votes: 3, undecided: "later", choices: [READY, HOLD, LATER] };

const open: EngineHarness[] = [];
async function harness(): Promise<EngineHarness> {
  const made = await engineHarness();
  open.push(made);
  return made;
}
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
  await cleanEngineRuns();
});
afterAll(dropSchema);

const answer = (choice: string, reason = `${choice} because`, over: Json = {}): { stdout: string } => ({ stdout: JSON.stringify({ ...realJudgeResult, structured_output: { choice, reason }, result: JSON.stringify({ choice, reason }), ...over }) });
/** Claude Code after its model could not be reached: a result with an error and a cost, and no answer. */
const broke = { exitCode: 1, stdout: JSON.stringify({ ...realJudgeResult, is_error: true, terminal_reason: "api_error", structured_output: undefined, result: "API Error: 529" }) };
const command = (id: string): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, args: [] } });
const flow = (config: Json, more: Json = {}): Json => engineFlow(
  [{ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", ...config }, ...more }, command("after-ready"), command("after-hold"), command("after-failure")],
  [["start", "judge"], ["judge", "after-ready", "ready"], ["judge", "after-hold", "hold"], ["judge", "after-failure", "failure"]],
);
/** What `times` answers of the recorded one cost, without the dust of adding fractions. */
const total = (times: number): number => Number((COST * times).toFixed(9));
const asked = (h: EngineHarness): number => h.execs.filter((one) => one.command === "claude").length;
const next = (h: EngineHarness): string[] => h.execs.filter((one) => one.command !== "claude").map((one) => one.command);
const judge = async (h: EngineHarness, runId: string) => (await h.steps(runId)).get("judge")!;
/** Ten minutes on, as the server's own sweep finds things: a delayed retry, or a step whose job was lost. */
async function later(h: EngineHarness): Promise<void> {
  h.clock.now += 10 * 60_000;
  await h.engine.sweep();
  await h.drain();
}
/** Answers the judge in order, each once it was asked. */
async function ballot(h: EngineHarness, config: Json, choices: readonly string[]): Promise<string> {
  const { runId } = await h.start(flow(config));
  for (const [index, choice] of choices.entries()) {
    expect(asked(h)).toBe(index + 1);
    await h.answerExec(index, answer(choice));
  }
  return runId;
}

describe("[TC-PDFLOW-895] a judge that says nothing of votes", () => {
  it("[TC-PDFLOW-895] asks once and its output is what it was, with votes 1 too", async () => {
    for (const config of [{}, { votes: 1 }]) {
      const h = await harness();
      const runId = await ballot(h, { choices: [READY, HOLD], ...config }, ["ready"]);
      expect(asked(h)).toBe(1);
      expect((await judge(h, runId)).output).toEqual({ choice: "ready", reason: "ready because", costUsd: COST, durationMs: TOOK });
      expect(next(h)).toEqual(["after-ready"]);
    }
  });
});

describe("[TC-PDFLOW-896] what the answers come to", () => {
  it("[TC-PDFLOW-896] a choice that needs every answer is taken when all three are that one", async () => {
    const h = await harness();
    const runId = await ballot(h, all, ["ready", "ready", "ready"]);
    expect(asked(h)).toBe(3);
    expect(await judge(h, runId)).toMatchObject({ status: "succeeded", branch: "ready", attempt: 0, output: { choice: "ready" } });
    expect(next(h)).toEqual(["after-ready"]);
  });

  it("[TC-PDFLOW-897] one different answer of three goes to the undecided choice, the last one too", async () => {
    const h = await harness();
    const runId = await ballot(h, all, ["ready", "ready", "hold"]);
    expect(await judge(h, runId)).toMatchObject({ status: "succeeded", branch: "hold" });
    expect(next(h)).toEqual(["after-hold"]);
  });

  it("[TC-PDFLOW-898] an ordinary choice is taken by the most answers, and a level count is undecided", async () => {
    const won = await harness();
    expect((await judge(won, await ballot(won, most, ["hold", "ready", "ready"]))).branch).toBe("ready");
    const level = await harness();
    expect((await judge(level, await ballot(level, most, ["hold", "ready", "later"]))).branch).toBe("later");
    const two = await harness();
    expect((await judge(two, await ballot(two, { ...most, votes: 2 }, ["hold", "ready"]))).branch).toBe("later");
  });

  it("[TC-PDFLOW-899] asks no more once the rest can change nothing", async () => {
    const h = await harness();
    const held = await ballot(h, all, ["hold"]);
    expect(asked(h)).toBe(1);
    expect(await judge(h, held)).toMatchObject({ branch: "hold", output: { choice: "hold", votes: [{ choice: "hold" }], costUsd: COST } });
    const majority = await harness();
    await ballot(majority, most, ["ready", "ready"]);
    expect(asked(majority)).toBe(2);
    expect(next(majority)).toEqual(["after-ready"]);
  });

  it("[TC-PDFLOW-909] the output has every answer with its reason, and no reason when they decided nothing", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(all));
    await h.answerExec(0, answer("ready", "Two files"));
    await h.answerExec(1, answer("hold", "No test for it"));
    expect((await judge(h, runId)).output).toEqual({
      choice: "hold", reason: "", costUsd: total(2), durationMs: TOOK * 2,
      votes: [{ choice: "ready", reason: "Two files" }, { choice: "hold", reason: "No test for it" }],
    });
    const won = await harness();
    const { runId: decided } = await won.start(flow(most));
    for (const [index, [choice, reason]] of ([["hold", "No"], ["ready", "The first to say so"], ["ready", "Another"]] as const).entries()) await won.answerExec(index, answer(choice, reason));
    expect((await judge(won, decided)).output).toMatchObject({ choice: "ready", reason: "The first to say so" });
  });
});

describe("[TC-PDFLOW-900] how it asks", () => {
  it("[TC-PDFLOW-900] one after another, the same question, never two at once", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(all));
    expect(asked(h)).toBe(1);
    expect(await judge(h, runId)).toMatchObject({ status: "waiting", attempt: 0 });
    h.clock.now += 60_000;
    await h.answerExec(0, answer("ready"));
    expect(asked(h)).toBe(2);
    await h.answerExec(1, answer("ready"));
    expect(asked(h)).toBe(3);
    expect(new Set(h.execs.map((one) => one.stdin)).size).toBe(1);
    // Each has the whole time limit, not what the one before left of it.
    expect((await judge(h, runId)).deadlineAt!.getTime()).toBeGreaterThanOrEqual(h.clock.now + 120_000);
    expect(new Set(h.execs.map((one) => one.timeoutMs))).toEqual(new Set([120_000]));
    // And is looked at when its own time is up, not when the sweep comes by.
    expect(h.delayed.map((job) => job.delayMs >= 120_000)).toEqual([true, true, true]);
  });

  it("[TC-PDFLOW-901] the step's cost and time are the sums of its answers", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(all));
    await h.answerExec(0, answer("ready"));
    expect((await judge(h, runId)).output).toEqual({ votes: [{ choice: "ready", reason: "ready because" }], costUsd: COST, durationMs: TOOK });
    await h.answerExec(1, answer("ready"));
    await h.answerExec(2, answer("ready"));
    const { costUsd, durationMs } = (await judge(h, runId)).output as { costUsd: number; durationMs: number };
    expect(costUsd).toBe(total(3));
    expect(durationMs).toBe(TOOK * 3);
    expect((await h.service.getRun(ORG, runId)).judgeCostUsd).toBeCloseTo(COST * 3, 6);
  });

  it("[TC-PDFLOW-901] a sum of cents reads as one, and an answer that reported no cost adds nothing", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(all));
    await h.answerExec(0, answer("ready", "a", { total_cost_usd: 0.1 }));
    await h.answerExec(1, answer("ready", "b", { total_cost_usd: 0.2 }));
    expect((await judge(h, runId)).output!.costUsd).toBe(0.3);
    await h.answerExec(2, answer("ready", "c", { total_cost_usd: undefined }));
    expect((await judge(h, runId)).output!.costUsd).toBe(0.3);
  });

  it("[TC-PDFLOW-902] an answer that fails fails the step, with the answers before it and what they cost", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(all));
    await h.answerExec(0, answer("ready"));
    await h.answerExec(1, broke);
    expect(await judge(h, runId)).toMatchObject({ status: "failed", code: "JUDGE_FAILED", output: { votes: [{ choice: "ready" }], costUsd: total(2), durationMs: TOOK * 2, failure: { terminalReason: "api_error" } } });
    expect(asked(h)).toBe(2);
    expect(next(h)).toEqual(["after-failure"]);

    // Out of time, its own cost is not known: what was paid before it is still there.
    const late = await harness();
    const { runId: second } = await late.start(flow(all));
    await late.answerExec(0, answer("ready"));
    await late.answerExec(1, { exitCode: -1, timedOut: true });
    expect(await judge(late, second)).toMatchObject({ status: "failed", code: "EXEC_TIMEOUT", output: { votes: [{ choice: "ready" }], costUsd: COST } });
  });

  it("[TC-PDFLOW-902] a retry asks for all of them again and keeps what was answered before", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(all, { retry: { attempts: 1, delayMs: 1_000 } }));
    await h.answerExec(0, answer("ready"));
    await h.answerExec(1, broke);
    await later(h);
    for (const index of [2, 3, 4]) await h.answerExec(index, answer("ready"));
    const step = await judge(h, runId);
    expect(asked(h)).toBe(5);
    expect(step).toMatchObject({ status: "succeeded", branch: "ready", output: { previousAttempts: [{ code: "JUDGE_FAILED", votes: [{ choice: "ready" }], costUsd: total(2) }] } });
    expect(step.output!.votes).toHaveLength(3);
    expect((await h.service.getRun(ORG, runId)).judgeCostUsd).toBeCloseTo(COST * 5, 6);
  });

  it("[TC-PDFLOW-903] a server that starts again goes on from the answers it has", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(all));
    const { revision } = await h.run(runId);
    // Paused while the first answer is out: it is heard, and no other is asked for.
    const paused = await h.service.pauseRun(ORG, runId, OWNER, revision);
    await h.answerExec(0, answer("ready"));
    expect(asked(h)).toBe(1);
    expect(await judge(h, runId)).toMatchObject({ status: "queued", output: { votes: [{ choice: "ready" }] } });
    await h.service.resumeRun(ORG, runId, OWNER, paused.revision);
    h.loseQueue();
    expect(asked(h)).toBe(1);
    await later(h);
    expect(asked(h)).toBe(2);
    await h.answerExec(1, answer("ready"));
    await h.answerExec(2, answer("ready"));
    expect(asked(h)).toBe(3);
    expect(await judge(h, runId)).toMatchObject({ branch: "ready", attempt: 0 });
  });

  it("[TC-PDFLOW-904] a cancel asks for no more after the one that is out", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(all));
    await h.answerExec(0, answer("ready"));
    expect(asked(h)).toBe(2);
    await h.service.cancelRun(ORG, runId, OWNER);
    await h.answerExec(1, answer("ready"));
    await later(h);
    expect(asked(h)).toBe(2);
    expect((await h.run(runId)).status).toBe("cancelled");
    expect((await judge(h, runId)).status).toBe("cancelled");
  });

  it("[TC-PDFLOW-900] a loop that was slow to count an answer does not undo the question another has asked since", async () => {
    const f = await engineRun();
    f.answers.set("claude", answer("ready"));
    const asks = (): number => f.out.filter((sent) => sent.kind === "exec" && sent.what.command === "claude").length;
    const steps = f.db.getRepository(WorkflowStep);
    const update = steps.update.bind(steps);
    const meanwhile: number[] = [];
    steps.update = async (where, patch) => {
      const output = patch.output as Json | null | undefined;
      if (patch.status === "queued" && Array.isArray(output?.votes) && meanwhile.length === 0) {
        meanwhile.push(asks());
        // The step looks abandoned by then: the sweep hands it on, and the other loop counts and asks.
        f.clock.now += 121_000;
        await f.sweep();
        const [held] = await steps.find({ where: { nodeId: "judge" } });
        for (let loop = 0; loop < 2; loop++) await f.engine.step({ stepId: held!.id });
        meanwhile.push(asks());
      }
      return update(where, patch);
    };
    const run = await f.start(flow(all));
    expect(meanwhile).toEqual([1, 2]);
    expect(asks()).toBe(3);
    expect((await f.steps(run.id)).get("judge")).toMatchObject({ status: "succeeded", branch: "ready", attempt: 0, output: { votes: [{}, {}, {}], costUsd: total(3) } });
  });

  it("[TC-PDFLOW-900] run by itself from its settings it asks the same way, and that run costs the sum", async () => {
    const h = await harness();
    const { id } = await h.service.create(ORG, OWNER, flow(all));
    const { run } = await h.service.runNode(ORG, id, { ...OWNER, person: true }, { nodeId: "judge" }, { hostPaths: true, readKey: false });
    await h.drain();
    for (const [index, choice] of ["ready", "ready", "hold"].entries()) {
      expect(asked(h)).toBe(index + 1);
      await h.answerExec(index, answer(choice));
    }
    const ended = await h.service.getRun(ORG, run.id, OWNER);
    expect(ended).toMatchObject({ status: "succeeded", judgeCostUsd: Number((COST * 3).toFixed(6)) });
    expect(ended.steps.find((step) => step.nodeId === "judge")).toMatchObject({ branch: "hold", output: { choice: "hold", reason: "" } });
    expect(next(h)).toEqual([]);
  });

  it("[TC-PDFLOW-911] a dry run asks for real, as often", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(all), { dryRun: true });
    for (const index of [0, 1, 2]) await h.answerExec(index, answer("ready"));
    expect(asked(h)).toBe(3);
    expect((await h.run(runId)).dryRun).toBe(true);
    expect(await judge(h, runId)).toMatchObject({ branch: "ready", output: { costUsd: total(3) } });
  });
});
