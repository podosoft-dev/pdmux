import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AppException } from "../common/app-exception";
import { cleanEngineRuns, engineRun } from "./engine-run.fixture";
import { engineFlow, engineHarness, HOST, ORG, OWNER, type EngineHarness } from "./engine.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { dropSchema } from "./issue-flow.fixture";
import type { WorkflowStep } from "./workflow.entity";

/** A judge that asks several times, and one of its questions never reaches the host. */

setDefaultTimeout(20_000);
type Json = Record<string, unknown>;

const COST = realJudgeResult.total_cost_usd;
const TOOK = realJudgeResult.duration_ms;
const HOLD = { id: "hold", description: "Stop" };
const all = { votes: 3, undecided: "hold", choices: [{ id: "ready", description: "Go on", unanimous: true }, HOLD] };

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

const answer = (choice: string, reason = `${choice} because`): { stdout: string } => ({ stdout: JSON.stringify({ ...realJudgeResult, structured_output: { choice, reason }, result: JSON.stringify({ choice, reason }) }) });
/** A judge and a step after its answer. No line leaves its failure, so that ends the run and a person can try the step again. */
const flow = (config: Json): Json => engineFlow(
  [{ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", ...config } }, { id: "after-ready", type: "host.exec", config: { hostId: HOST, command: "after-ready", args: [] } }],
  [["start", "judge"], ["judge", "after-ready", "ready"]],
);
/** What `times` answers of the recorded one cost, without the dust of adding fractions. */
const total = (times: number): number => Number((COST * times).toFixed(9));
const asked = (h: EngineHarness): number => h.execs.filter((one) => one.command === "claude").length;
const judge = async (h: EngineHarness, runId: string): Promise<WorkflowStep> => (await h.steps(runId)).get("judge")!;
/** Ten minutes on, as the server's own sweep finds things: a delayed retry. */
async function later(h: EngineHarness): Promise<void> {
  h.clock.now += 10 * 60_000;
  await h.engine.sweep();
  await h.drain();
}

describe("[TC-PDAUTO-260] a question that never reached the host", () => {
  const five = { ...all, votes: 5 };
  /** What the agent says while it runs as many commands as it may. */
  const busy = { exitCode: -1, code: "EXEC_BUSY", message: "The agent is already running the maximum number of commands" };
  const unsent = { code: "EXEC_BUSY", costUsd: null, durationMs: null };

  it("[TC-PDAUTO-260] is asked again by itself, and the answers before it stay with what they cost", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(five));
    for (const index of [0, 1, 2, 3]) await h.answerExec(index, answer("ready"));
    await h.answerExec(4, busy);
    const waits = await judge(h, runId);
    expect(waits).toMatchObject({ status: "queued", attempt: 1 });
    expect(waits.output).toEqual({ votes: Array.from({ length: 4 }, () => ({ choice: "ready", reason: "ready because" })), costUsd: total(4), durationMs: TOOK * 4, previousAttempts: [{ at: expect.any(String), message: expect.any(String), ...unsent }] });
    await later(h);
    expect(asked(h)).toBe(6);
    await h.answerExec(5, answer("ready", "The fifth"));
    const step = await judge(h, runId);
    expect(step).toMatchObject({ status: "succeeded", branch: "ready", output: { choice: "ready", costUsd: total(5), durationMs: TOOK * 5, previousAttempts: [unsent] } });
    expect((step.output!.votes as Json[]).map((vote) => vote.reason)).toEqual([...Array.from({ length: 4 }, () => "ready because"), "The fifth"]);
    expect(asked(h)).toBe(6);
    expect((await h.service.getRun(ORG, runId)).judgeCostUsd).toBeCloseTo(COST * 5, 6);
  });

  it("[TC-PDAUTO-260] is asked only so often for the whole step, and a person's retry starts over", async () => {
    const h = await harness();
    const { runId } = await h.start(flow(five));
    await h.answerExec(0, answer("ready"));
    // Refused, heard, refused: an answer in between does not begin the count again.
    await h.answerExec(1, busy);
    await later(h);
    await h.answerExec(2, answer("ready"));
    for (const index of [3, 4, 5]) {
      await h.answerExec(index, busy);
      await later(h);
    }
    const failed = await judge(h, runId);
    expect(failed).toMatchObject({ status: "failed", code: "EXEC_BUSY", attempt: 3, output: { votes: [{}, {}], costUsd: total(2), previousAttempts: [unsent, unsent, unsent] } });
    expect(asked(h)).toBe(6);
    const ended = await h.run(runId);
    expect(ended.status).toBe("failed");

    await h.service.retryStep(ORG, runId, failed.id, OWNER, ended.revision);
    await h.drain();
    expect((await judge(h, runId)).output).toEqual({ previousAttempts: [expect.objectContaining(unsent), expect.objectContaining(unsent), expect.objectContaining(unsent), expect.objectContaining({ code: "EXEC_BUSY", costUsd: total(2), votes: [{ choice: "ready", reason: "ready because" }, { choice: "ready", reason: "ready because" }] })] });
    for (const index of [6, 7, 8, 9, 10]) await h.answerExec(index, answer("ready"));
    expect(asked(h)).toBe(11);
    expect(await judge(h, runId)).toMatchObject({ status: "succeeded", output: { votes: [{}, {}, {}, {}, {}], costUsd: total(5) } });
    expect((await h.service.getRun(ORG, runId)).judgeCostUsd).toBeCloseTo(COST * 7, 6);
  });

  it("[TC-PDAUTO-260] a host that went offline between two questions, or before the first, is the same", async () => {
    for (const offlineAt of [1, 2]) {
      let sent = 0;
      let tried = 0;
      const f = await engineRun({
        exec: {
          run: async () => {
            if (++tried === offlineAt) throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
            sent++;
            return { commandId: "c", exitCode: 0, stderr: "", truncated: false, timedOut: false, code: null, message: "", ...answer("ready") } as never;
          },
        },
      });
      const run = await f.start(flow(all));
      const gone = (await f.steps(run.id)).get("judge")!;
      expect(gone).toMatchObject({ status: "queued", attempt: 1 });
      const attempt = { at: expect.any(String), code: "HOST_OFFLINE", message: "This host's agent is not connected", costUsd: null, durationMs: null };
      expect(gone.output).toEqual({ previousAttempts: [attempt], ...(offlineAt === 2 ? { votes: [{ choice: "ready", reason: "ready because" }], costUsd: COST, durationMs: TOOK } : {}) });
      f.restart();
      f.clock.now += 60_000;
      await f.settle();
      expect((await f.steps(run.id)).get("judge")).toMatchObject({ status: "succeeded", branch: "ready", output: { votes: [{}, {}, {}], costUsd: total(3), previousAttempts: [attempt] } });
      // Three answers were paid for, not one more; the fourth command is the step after it.
      expect([sent, tried]).toEqual([4, 5]);
    }
  });

  it("[TC-PDAUTO-260] leaves every other step as it was: a command that was refused starts over with that refusal alone on it", async () => {
    const h = await harness();
    const { runId } = await h.start(engineFlow([{ id: "build", type: "host.exec", config: { hostId: HOST, command: "build", args: [] } }], [["start", "build"]]));
    await h.answerExec(0, busy);
    expect((await h.steps(runId)).get("build")).toMatchObject({
      status: "queued", attempt: 1,
      // As a question that was not sent: its code and its sentence, and no result that would read like a command that failed.
      output: { firstStartedAt: expect.any(String), previousAttempts: [{ startedAt: expect.any(String), at: expect.any(String), code: "EXEC_BUSY", message: "The host was already running its maximum of commands" }] },
    });
    expect((await h.steps(runId)).get("build")?.output).not.toHaveProperty("previousAttempts.0.exitCode");
    await later(h);
    expect(h.execs.map((one) => one.command)).toEqual(["build", "build"]);
  });
});
