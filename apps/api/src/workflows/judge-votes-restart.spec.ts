import { describe, expect, it, setDefaultTimeout } from "bun:test";

import { engineFlow, HOST, ORG, type EngineHarness } from "./engine.fixture";
import { afterRestart, restartHarnesses } from "./exec-restart.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import type { WorkflowStep } from "./workflow.entity";

/**
 * A command that was running when the server started again. The agent, connected again, sends its result; nobody in the new
 * process waits for it, so the step that sent it takes it by the command's id (`takeExecResult`).
 */

setDefaultTimeout(20_000);
type Json = Record<string, unknown>;

const COST = realJudgeResult.total_cost_usd;
const TOOK = realJudgeResult.duration_ms;
const all = { votes: 3, undecided: "hold", timeoutSec: 60, choices: [{ id: "ready", description: "Go on", unanimous: true }, { id: "hold", description: "Stop" }] };

const harness = restartHarnesses();

const answer = (choice: string): { stdout: string } => ({ stdout: JSON.stringify({ ...realJudgeResult, structured_output: { choice, reason: `${choice} because` }, result: JSON.stringify({ choice, reason: `${choice} because` }) }) });
const judgeFlow = (config: Json): Json => engineFlow(
  [{ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", ...config } }, { id: "after-ready", type: "host.exec", config: { hostId: HOST, command: "after-ready", args: [] } }],
  [["start", "judge"], ["judge", "after-ready", "ready"]],
);
const total = (times: number): number => Number((COST * times).toFixed(9));
const judge = async (h: EngineHarness, runId: string): Promise<WorkflowStep> => (await h.steps(runId)).get("judge")!;
async function later(h: EngineHarness): Promise<void> {
  h.clock.now += 10 * 60_000;
  await h.engine.sweep();
  await h.drain();
}

describe("[TC-PDAUTO-280] a question whose command ran across a restart", () => {
  it("[TC-PDAUTO-280] its result is taken after the restart and the step decides on every answer, as without one", async () => {
    const h = await harness();
    const { runId } = await h.start(judgeFlow(all));
    await h.answerExec(0, answer("ready"));
    expect(h.execs).toHaveLength(2);
    expect(await afterRestart(h, 1, answer("ready"))).toBe(true);
    // The third question is asked as it would be had nothing restarted, and decides with the two before it.
    expect(h.execs).toHaveLength(3);
    await h.answerExec(2, answer("ready"));
    const step = await judge(h, runId);
    expect(step.status).toBe("succeeded");
    expect(step.branch).toBe("ready");
    expect((step.output?.votes as unknown[]).length).toBe(3);
    expect(step.output).not.toHaveProperty("unanswered");
    expect((await h.steps(runId)).get("after-ready")).toBeDefined();
  });
});

describe("[TC-PDAUTO-281] what a restarted answer cost", () => {
  it("[TC-PDAUTO-281] is added to the step's costUsd and durationMs", async () => {
    const h = await harness();
    const { runId } = await h.start(judgeFlow(all));
    await h.answerExec(0, answer("ready"));
    await afterRestart(h, 1, answer("ready"));
    await afterRestart(h, 2, answer("ready"));
    const step = await judge(h, runId);
    expect(step.status).toBe("succeeded");
    expect(step.output?.costUsd).toBe(total(3));
    expect(step.output?.durationMs).toBe(TOOK * 3);
    // And the run's own total (rounded to a millionth of a dollar), which is what a person is told the run cost.
    expect((await h.service.getRun(ORG, runId)).judgeCostUsd).toBeCloseTo(total(3), 6);
  });
});

describe("[TC-PDAUTO-282] a question whose result never came", () => {
  it("[TC-PDAUTO-282] the step keeps the answers it has and says which question got none and that its cost is not known", async () => {
    const h = await harness();
    const { runId } = await h.start(judgeFlow(all));
    await h.answerExec(0, answer("ready"));
    h.loseQueue();
    await later(h);
    await later(h);
    const step = await judge(h, runId);
    expect(step.status).toBe("needs-attention");
    expect(step.code).toBe("EXEC_UNCONFIRMED");
    expect((step.output?.votes as unknown[]).length).toBe(1);
    // The known part only; the missing one is said to be unknown, never counted as nothing.
    expect(step.output?.costUsd).toBe(total(1));
    expect(step.output?.unanswered).toEqual({ question: 2, costUsd: null, durationMs: null });
    expect(step.message).toContain("Question 2 of 3 got no answer; what it cost is not known");
  });
});
