import { muxActivitySchema } from "@pdmux/protocol";
import { afterEach, describe, expect, it } from "bun:test";

import type { HostView } from "../hosts/host-view";
import realJudgeResult from "./fixtures/judge-result.json";
import { engineFlow, engineHarness, HOST, type EngineHarness } from "./engine.fixture";
import type { WorkflowStep } from "./workflow.entity";

/**
 * The AI that a question of the CLI was sent to (`questions`), and the moment the step gives it up: its answer can come until then. An
 * `agent.judge` is in `deadline-answer.spec.ts` and `exec-late-answer.spec.ts`, as any command is.
 */
const open: EngineHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});
type Json = Record<string, unknown>;
const ASK = { kind: "permission", tool: "Bash", text: "npm test", questions: [], id: "occ-1" };
const COST = realJudgeResult.total_cost_usd;
const ALLOWS = JSON.stringify({ ...realJudgeResult, structured_output: { decision: "allow-once", reason: "It is part of the task" } });

/** A step whose CLI shows a permission question that the AI was asked about. */
async function judged(type: "agent.task" | "agent.wait", moving = true) {
  let shows: Json = { state: "idle", since: 0 };
  const h: EngineHarness = await engineHarness({
    moving,
    view: () => ({
      sessions: [{
        name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1,
        activity: muxActivitySchema.parse({ source: "hook", profile: "claude", ...shows }),
        automation: { enabled: true, enabledFrom: "session", lease: null, pending: null },
      }],
    }) as unknown as Partial<HostView>,
  });
  open.push(h);
  const seconds = (): number => Math.floor(h.clock.now / 1_000);
  const look = async (activity: Json): Promise<void> => {
    h.clock.now += 2_000;
    shows = { ...activity, since: seconds() };
    await h.engine.noteHostEvent({ type: "host.heartbeat", hostId: HOST });
    await h.drain();
  };
  shows = { state: "idle", since: seconds() - 60 };
  const questions = { by: "ai" };
  const nodes = type === "agent.task"
    ? [{ id: "work", type, config: { text: "Run the tests", questions } }]
    : [{ id: "ask", type: "agent.prompt", config: { text: "Run the tests" } }, { id: "work", type, config: { questions } }];
  const all = [{ id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } }, ...nodes];
  const { runId } = await h.start(engineFlow(all, all.map(({ id }, at) => [at === 0 ? "start" : all[at - 1]!.id, id])));
  await h.finish(0, "done");
  await look({ state: "busy" });
  await look({ state: "waiting", ask: ASK });
  const row = async (): Promise<WorkflowStep> => (await h.steps(runId)).get("work")!;
  const step = await row();
  expect(h.execs).toHaveLength(1);
  expect(step).toMatchObject({ status: "waiting", output: { desk: { phase: "judge" } } });
  /** The judge allows it; whether a step still waits for that. */
  const answer = (): Promise<boolean> => h.engine.takeExecResult(HOST, { commandId: step.dispatchId!, exitCode: 0, stdout: ALLOWS, stderr: "", truncated: false, timedOut: false, code: null, message: "" });
  return { h, row, answer, judgeUntil: (step.output?.desk as { judgeUntil: number }).judgeUntil };
}
const deskOf = ({ output }: WorkflowStep): Json => output?.desk as Json;
const MOMENTS = ["while the step looks", "before the timeout is recorded", "in the same millisecond as the timeout"] as const;
const keys = (h: EngineHarness): Json[] => h.submits.filter(({ action }) => action === "keys").map(({ request }) => request);

describe("the answer of an AI that a question was sent to, as its time is over", () => {
  it.each((["agent.task", "agent.wait"] as const).flatMap((type) => MOMENTS.map((moment) => [type, moment] as const)))("[TC-PDAUTO-684] is what the question gets: %s, %s", async (type, moment) => {
    const { h, row, answer, judgeUntil } = await judged(type, moment !== "in the same millisecond as the timeout");
    const { steps } = h.engine["deps"].repos;
    const update = steps.update.bind(steps);
    let came = false;
    const comes = async (): Promise<void> => {
      if (came) return;
      came = true;
      expect(await answer()).toBe(true);
    };
    steps.update = async (where, patch) => {
      const { status, dispatchId } = patch as { status?: string; dispatchId?: string | null };
      if (moment !== "while the step looks" && dispatchId === null) await comes();
      const moved = await update(where, patch);
      if (moment === "while the step looks" && status === "running") await comes();
      return moved;
    };
    h.clock.now = judgeUntil + 60_000;
    await h.engine.sweep();
    await h.drain();
    expect(came).toBe(true);
    const step = await row();
    // The press is on its way to the session, and no person was asked.
    expect(keys(h)).toMatchObject([{ askId: ASK.id, answer: { act: "allow" } }]);
    expect(deskOf(step)).toMatchObject({ phase: "answer", held: null, costUsd: COST, verdict: { reason: "It is part of the task" } });
    expect(step.output).not.toHaveProperty("deskResult");
    await h.finish(h.submits.findIndex(({ action }) => action === "keys"), "done");
    expect(deskOf(await row()).decisions).toMatchObject([{ by: "ai", kind: "permission" }]);
  });

  it.each(["agent.task", "agent.wait"] as const)("[TC-PDAUTO-684] a person gets the question of one that did not answer, and what it cost counts when it does: %s", async (type) => {
    const { h, row, answer, judgeUntil } = await judged(type);
    const { dispatchId } = await row();
    h.clock.now = judgeUntil + 60_000;
    await h.engine.sweep();
    await h.drain();
    const given = await row();
    expect(given).toMatchObject({ status: "waiting", dispatchId: null });
    expect(deskOf(given)).toMatchObject({ phase: "turn", held: { id: ASK.id, why: "judge-failed" }, costUsd: 0, decisions: [{ by: "held", why: "judge-failed" }] });
    expect(await answer()).toBe(false);
    await h.answerExec(0, { commandId: dispatchId!, stdout: ALLOWS });
    expect(keys(h)).toEqual([]);
    expect(deskOf(await row())).toMatchObject({ held: { why: "judge-failed" }, costUsd: COST });
  });
});
