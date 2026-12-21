/**
 * Prints the steps of a detached command, and of an `agent.run` that goes on with another, as the server itself writes them: its
 * own engine runs here against the host its own specs use. `workflow-job-states.test.ts` starts this file with Bun in the
 * API's folder, whose settings its entities need, and reads what it wrote. ⚠ NOTHING IS MADE UP HERE: a step goes through `runRead`, which is what the page is given.
 */
import { it } from "bun:test";
import { writeFileSync } from "node:fs";
import { RUN_CONVERSATION, runHarnesses, STREAM, type RunHarness } from "../../../api/src/workflows/agent-run.fixture";
import { engineFlow, HOST, OWNER } from "../../../api/src/workflows/engine.fixture";
import { runRead } from "../../../api/src/workflows/workflows.service";

type Json = Record<string, unknown>;
const MINUTE = 60_000;
const TALK = "5b0c1f0e-8a53-4f5e-9d0b-2f7f6a1f9c11";
const made = runHarnesses();
const by = { id: OWNER.id, name: OWNER.name, person: true };
const suite = { id: "suite", type: "host.exec", config: { hostId: HOST, command: "suite", detached: true, timeLimitMinutes: 120 } };
const flow = (over: Json = {}): Json => engineFlow([{ ...suite, config: { ...suite.config, ...over } }], [["start", "suite"]]);
const claude = (id: string, config: Json): Json => ({ id, type: "agent.run", config: { prompt: `Do ${id}`, timeLimitMinutes: 60, ...config } });
const both = engineFlow([claude("plan", { hostId: HOST, cwd: "app" }), claude("work", { resume: "plan" })], [["start", "plan"], ["plan", "work"]]);

const said: Record<string, { now: number; runStatus: string; step: unknown }> = {};
async function keep(name: string, h: RunHarness, runId: string, nodeId = "suite"): Promise<void> {
  const run = await h.run(runId);
  const step = runRead(run, [...(await h.steps(runId)).values()]).steps.find((one) => one.nodeId === nodeId);
  // As it crosses the wire: a key with nothing in it is gone.
  said[name] = JSON.parse(JSON.stringify({ now: h.clock.now, runStatus: run.status, step })) as (typeof said)[string];
}
/** A command that runs, and prints `output` when it is stopped. */
async function running(output = "two of nine regions\n"): Promise<{ h: RunHarness; runId: string; workflowId: string }> {
  const h = await made();
  h.host.printed = output;
  const { runId, workflowId } = await h.start(flow());
  await h.hear();
  return { h, runId, workflowId };
}
const cancel = async (h: RunHarness, runId: string): Promise<void> => {
  await h.engine.cancel(await h.run(runId), by);
  await h.drain();
};
const newest = (h: RunHarness): string => h.host.starts.at(-1)!.jobId;

it("prints the steps", async () => {
  {
    const { h, runId } = await running();
    await h.start(flow());
    const { runId: third } = await h.start(flow());
    await h.hear();
    await keep("place", h, third);
    await h.later(20 * MINUTE);
    await keep("running", h, runId);
    await cancel(h, runId);
    await keep("stopping", h, runId);
    await h.hear();
    await keep("stopped", h, runId);
  }
  {
    // One of the two places is free: the next run of the workflow waits for this one's job, which was told to stop.
    const { h, runId, workflowId } = await running();
    await cancel(h, runId);
    await keep("held", h, await h.again(workflowId));
  }
  {
    const h = await made();
    h.host.deaf = true;
    await keep("sent", h, (await h.start(flow())).runId);
  }
  {
    const h = await made();
    h.host.ability = "away";
    await keep("offline", h, (await h.start(flow())).runId);
  }
  {
    const { h, runId } = await running();
    h.host.deaf = true;
    await h.later(121 * MINUTE + 5_000);
    await keep("stoppingLate", h, runId);
  }
  {
    const { h, runId } = await running();
    await h.later(123 * MINUTE);
    await keep("late", h, runId);
  }
  for (const why of ["cancel", "limit"]) {
    const { h, runId } = await running();
    h.host.stubborn = true;
    if (why === "cancel") await cancel(h, runId);
    await h.later((why === "cancel" ? 2 : 123) * MINUTE);
    await keep(`unconfirmed, ${why}`, h, runId);
    h.host.stubborn = false;
    await h.later(5 * MINUTE);
    await keep(`gone, ${why}`, h, runId);
  }
  // 143 is a shell's, whose command the signal ended; of a process of its own the agent says -1.
  for (const [name, exitCode] of [["stopped by another", 143], ["stopped without a code", -1]] as const) {
    const { h, runId } = await running();
    h.host.jobs.set(newest(h), h.host.state(newest(h), { state: "stopped", exitCode, stdout: "two of nine regions\n" }));
    await h.back();
    await keep(name, h, runId);
  }
  for (const refuse of ["JOB_START_FAILED", "JOBS_UNSUPPORTED"]) {
    const h = await made();
    h.host.refuse = refuse;
    const { runId } = await h.start(flow());
    await h.hear();
    await keep(refuse, h, runId);
  }
  for (const [name, totals] of [["changed", [[RUN_CONVERSATION, 0.4], [TALK, 0.7]]], ["below", [[TALK, 0.2]]]] as const) {
    const h = await made();
    const start = await h.start(flow({ report: true }));
    const report = async (lines: readonly (readonly [string, number])[]): Promise<void> => {
      await h.hear();
      h.host.end(newest(h), { stdout: lines.map(([conversationId, totalCostUsd]) => `pdmux-report: ${JSON.stringify({ conversationId, totalCostUsd })}\n`).join("") });
      await h.hear();
    };
    if (name === "below") await report([[TALK, 1.2]]);
    const runId = name === "below" ? await h.again(start.workflowId) : start.runId;
    await report(totals);
    await keep(`report ${name}`, h, runId);
  }
  for (const [name, total] of [["went on", 0.75], ["went on from zero", 0.3]] as const) {
    const h = await made();
    const { runId } = await h.start(both);
    for (const cost of [0.5, total]) {
      await h.hear();
      h.host.end(newest(h), { stdout: STREAM.replace(/"total_cost_usd":[\d.]+/, `"total_cost_usd":${cost}`) });
    }
    await h.hear();
    await keep(name, h, runId, "work");
  }
  {
    const h = await made();
    const { runId } = await h.start(both);
    await h.hear();
    h.host.end(h.jobId(), { stdout: "", exitCode: 0 });
    await h.hear();
    await h.later(MINUTE);
    await keep("plan without a conversation", h, runId, "plan");
  }
  {
    const h = await made();
    const { runId } = await h.start(both);
    await h.hear();
    h.host.stubborn = true;
    await cancel(h, runId);
    await h.later(2 * MINUTE);
    h.host.stubborn = false;
    await h.later(5 * MINUTE);
    await keep("claude gone", h, runId, "plan");
  }
  // A host that never had the job: a pause gives it up. After the pause its host is away.
  for (const [name, definition, nodeId] of [["claude", both, "plan"], ["command", flow(), "suite"]] as const) {
    const h = await made();
    h.host.deaf = true;
    const { runId } = await h.start(definition);
    let run = await h.run(runId);
    await h.engine.pause(run, run.revision, by);
    await h.back();
    await keep(`let go of, ${name}`, h, runId, nodeId);
    h.host.ability = "away";
    run = await h.run(runId);
    await h.engine.resume(run, run.revision, by);
    await h.hear();
    await keep(`let go of and away, ${name}`, h, runId, nodeId);
  }
  writeFileSync(process.env.JOB_STEPS_OUT!, JSON.stringify(said, null, 2));
}, 120_000);
