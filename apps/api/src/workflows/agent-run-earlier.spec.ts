import { describe, expect, it, spyOn } from "bun:test";

import { runFlow, runHarnesses, type RunHarness } from "./agent-run.fixture";
import { HOST, ORG, OWNER } from "./engine.fixture";

const made = runHarnesses();
const MINUTE = 60_000;
const by = { id: OWNER.id, name: OWNER.name };
const work = async (h: RunHarness, runId: string) => (await h.steps(runId)).get("work");

/** A run that was cancelled and whose Claude still works: its host answers again, and says that it cannot end it. */
async function leftBehind(view?: Parameters<typeof made>[0]): Promise<{ h: RunHarness; workflowId: string; runId: string; old: string }> {
  const h = await made(view);
  const { workflowId, runId } = await h.start(runFlow());
  await h.hear();
  h.host.stubborn = true;
  await h.engine.cancel(await h.run(runId), by);
  await h.hear();
  expect(await work(h, runId)).toMatchObject({ status: "cancelled", code: "JOB_STOP_UNCONFIRMED" });
  expect(h.host.running).toBe(1);
  return { h, workflowId, runId, old: h.jobId() };
}

async function goneOn(h: RunHarness, runId: string): Promise<string> {
  const { id } = await h.service.continueRun(ORG, runId, OWNER, { nodeId: "work", confirm: true });
  await h.hear();
  return id;
}

describe("agent.run beside a Claude of its workflow that was not seen gone", () => {
  it("[TC-PDAUTO-430] a continued run is accepted and starts none until its host says that the old one is gone, however long that takes", async () => {
    const { h, runId } = await leftBehind();
    const next = await goneOn(h, runId);
    expect(h.host.starts).toHaveLength(1);
    expect(await work(h, next)).toMatchObject({ status: "waiting", dispatchId: null, output: { heldFor: "earlier" } });
    // ⚠ LONGER THAN THE STEP'S OWN LIMIT, and over a restart: nothing of the wait is in memory.
    for (let hour = 0; hour < 3; hour++) {
      h.loseQueue();
      await h.later(60 * MINUTE);
    }
    expect(await work(h, next)).toMatchObject({ status: "waiting", output: { heldFor: "earlier" } });
    expect(h.host.starts).toHaveLength(1);
    h.host.stubborn = false;
    await h.back();
    expect(h.host.starts).toHaveLength(2);
    expect(h.host.running).toBe(1);
    expect(h.host.starts[1]?.timeoutMs).toBeWithin(60 * MINUTE - 1_000, 60 * MINUTE + 1);
    h.host.end(h.host.starts[1]?.jobId ?? "");
    await h.hear();
    expect((await h.run(next)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-430] so does a run of its own, and the step that is tried again after its time limit; another workflow's starts", async () => {
    const { h, workflowId } = await leftBehind();
    const again = await h.again(workflowId);
    await h.hear();
    expect(await work(h, again)).toMatchObject({ status: "waiting", output: { heldFor: "earlier" } });
    const other = await h.start(runFlow());
    await h.hear();
    expect((await work(h, other.runId))?.dispatchId).toBe(h.host.starts[1]?.jobId ?? "");

    const late = await made();
    const { runId } = await late.start(runFlow());
    await late.hear();
    late.host.stubborn = true;
    await late.later(62 * MINUTE);
    const step = await work(late, runId);
    expect(step).toMatchObject({ status: "needs-attention", code: "JOB_STOP_UNCONFIRMED" });
    const run = await late.run(runId);
    if (!step) throw new Error("No step");
    await late.service.retryStep(ORG, runId, step.id, OWNER, run.revision);
    await late.hear();
    expect(late.host.starts).toHaveLength(1);
    expect(await work(late, runId)).toMatchObject({ status: "waiting", output: { heldFor: "earlier" } });
    late.host.stubborn = false;
    await late.later(MINUTE);
    expect(late.host.starts).toHaveLength(2);
    expect(late.host.running).toBe(1);
  });

  it("[TC-PDAUTO-430] one that is still being stopped holds the next run too, which no limit of the workflow keeps back", async () => {
    const h = await made();
    const { workflowId, runId } = await h.start(runFlow());
    await h.hear();
    h.host.deaf = true;
    await h.engine.cancel(await h.run(runId), by);
    await h.drain();
    h.host.deaf = false;
    const next = await h.again(workflowId);
    expect(await work(h, next)).toMatchObject({ status: "waiting", output: { heldFor: "earlier" } });
    await h.later(MINUTE);
    expect((await work(h, runId))?.status).toBe("cancelled");
    expect(h.host.starts).toHaveLength(2);
    expect(h.host.running).toBe(1);
  });

  it("[TC-PDAUTO-430] a host that no longer knows the job, or that was removed, ends the wait", async () => {
    for (const ends of ["not known", "removed"] as const) {
      const { h, runId, old } = await leftBehind();
      const next = await goneOn(h, runId);
      expect((await work(h, next))?.output?.heldFor, ends).toBe("earlier");
      if (ends === "not known") {
        // By the host's word alone: no look of the step's own, and no minute's sweep.
        h.host.outbox.push(h.host.state(old, {}));
        await h.hear();
      } else {
        await h.engine.noteHostEvent({ type: "host.removed", hostId: HOST });
        await h.hear();
      }
      expect((await work(h, next))?.dispatchId, ends).toBeString();
    }
  });

  it("[TC-PDAUTO-430] one whose old job goes just as it begins to wait is not left waiting for minutes", async () => {
    const { h, runId, old } = await leftBehind();
    const { agentRuns } = h.engine;
    const ask = agentRuns.earlier.bind(agentRuns);
    const asked = spyOn(agentRuns, "earlier").mockImplementationOnce(async (hostId, workflowId) => {
      const held = await ask(hostId, workflowId);
      await agentRuns.take(HOST, h.host.state(old, { state: "stopped", exitCode: 143 }));
      return held;
    });
    const next = await goneOn(h, runId);
    asked.mockRestore();
    expect((await work(h, next))?.output?.heldFor).toBe("earlier");
    await h.later(MINUTE + 1_000);
    expect(h.host.starts).toHaveLength(2);
  });

  it("[TC-PDAUTO-430] a Claude that works, and that nobody stops, holds no other run of its workflow back", async () => {
    const h = await made();
    const { workflowId } = await h.start(runFlow());
    await h.hear();
    const next = await h.again(workflowId);
    expect((await work(h, next))?.dispatchId).toBe(h.host.starts[1]?.jobId ?? "");
  });

  it("[TC-PDAUTO-430] it can be cancelled and paused meanwhile, and a paused run starts none when the old one is gone", async () => {
    const { h, runId } = await leftBehind();
    const cancelled = await goneOn(h, runId);
    await h.engine.cancel(await h.run(cancelled), by);
    await h.hear();
    expect((await work(h, cancelled))?.status).toBe("cancelled");
    const paused = await goneOn(h, runId);
    const before = await h.run(paused);
    await h.engine.pause(before, before.revision, by);
    h.host.stubborn = false;
    await h.back();
    await h.later(6 * MINUTE);
    expect([h.host.running, h.host.starts.length]).toEqual([0, 1]);
    const held = await h.run(paused);
    await h.engine.resume(held, held.revision, by);
    await h.hear();
    expect(h.host.starts).toHaveLength(2);
  });

  it("[TC-PDAUTO-430] only the time its host is away counts against its wait for the host", async () => {
    const { h, runId } = await leftBehind();
    h.host.ability = "away";
    const next = await goneOn(h, runId);
    expect((await work(h, next))?.output?.heldFor).toBe("offline");
    await h.later(20 * MINUTE);
    await h.back();
    expect((await work(h, next))?.output?.heldFor).toBe("earlier");
    await h.later(90 * MINUTE);
    h.host.ability = "away";
    await h.later(MINUTE);
    expect(await work(h, next)).toMatchObject({ status: "waiting", output: { heldFor: "offline" } });
    await h.later(35 * MINUTE);
    expect((await work(h, next))?.status).toBe("waiting");
    await h.later(8 * MINUTE);
    expect(await work(h, next)).toMatchObject({ status: "failed", code: "HOST_OFFLINE" });
    expect(h.host.starts).toHaveLength(1);
  });

  it("[TC-PDAUTO-430] the open pages are told when it begins to wait for the old one and when it starts", async () => {
    const { h, runId } = await leftBehind();
    const next = await goneOn(h, runId);
    expect((await work(h, next))?.output?.heldFor).toBe("earlier");
    const told = h.fleet.told;
    await h.later(10 * MINUTE);
    expect(h.fleet.told).toBe(told);
    h.host.stubborn = false;
    await h.back();
    expect(h.fleet.told).toBeGreaterThan(told);
  });
});
