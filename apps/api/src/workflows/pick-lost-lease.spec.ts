import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AppException } from "../common/app-exception";
import { cleanEngineRuns, ORG, type Json } from "./engine-run.fixture";
import { alive, live, openFleet, stopOpenFleets, type OpenFleet } from "./open-session.fixture";
import { WorkflowStep } from "./workflow.entity";

/** A server that stops between taking a session for a pick and writing down that it did. */

setDefaultTimeout(30_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const SECOND = 1_000;

/**
 * The next lease is taken, and the server stops there. The rest of that look does what it does after a refusal; `wentDown` then puts
 * the step back as it was written down before, which is all that the next server finds beside the lease.
 */
function stopAfterLease(at: OpenFleet): { wentDown(run: string): Promise<void> } {
  const { lease } = at.dispatches;
  let before: WorkflowStep | undefined;
  at.dispatches.lease = async (...args) => {
    at.dispatches.lease = lease;
    before = await at.pick(args[5]!);
    await lease(...args);
    throw new AppException("SESSION_LEASED", "the server stopped here", 409);
  };
  return {
    async wentDown(run) {
      await at.f.db.getRepository(WorkflowStep).update({ id: (await at.pick(run)).id }, { output: (before?.output ?? null) as never, updatedAt: new Date(at.f.clock.now) });
      at.f.restart();
      // What a server does as it starts: it reads which steps wait for a session.
      await at.f.sweep();
      await at.settle();
    },
  };
}
const leases = async (at: OpenFleet, run: string): Promise<string[]> => (await at.dispatches.leasesOfRun(ORG, run)).map(({ leaseId }) => leaseId);

describe("[TC-PDAUTO-800] a session taken just before the server stopped", () => {
  it.each([true, false])("[TC-PDAUTO-800] is taken again by the same step (open: %p), and holds one place", async (open) => {
    const at = await openFleet();
    const host = at.add(A, open ? {} : { live: [live("free")] });
    await at.beat(host);
    const { wentDown } = stopAfterLease(at);
    const run = await at.start(await at.save(open ? { maxPerHost: 1 } : { open: undefined, maxPerHost: 1 }));
    if (open) await at.beat(host);
    await wentDown(run);
    const [lost] = await leases(at, run);
    expect([(await at.pick(run)).status, typeof lost]).toEqual(["waiting", "string"]);
    // Not known to be lost yet: another step of the run could be about to write it down.
    await at.beat(host, SECOND);
    expect([(await at.pick(run)).status, await leases(at, run)]).toEqual(["waiting", [lost!]]);
    await at.beat(host, 15 * SECOND);
    const step = await at.pick(run);
    expect(step.status).toBe("succeeded");
    expect(step.output?.sessionKey).toBe(alive(host)[0]!.id);
    expect([alive(host).length, await leases(at, run)]).toEqual([1, [step.output?.leaseId as string]]);
    expect(step.output?.leaseId).not.toBe(lost);
  });

  it.each([true, false])("[TC-PDAUTO-800] also when the step was still being looked at, which is how a killed server leaves it (open: %p)", async (open) => {
    const at = await openFleet();
    const host = at.add(A, open ? {} : { live: [live("free")] });
    await at.beat(host);
    const { wentDown } = stopAfterLease(at);
    const run = await at.start(await at.save(open ? { maxPerHost: 1 } : { open: undefined, maxPerHost: 1 }));
    if (open) await at.beat(host);
    await at.f.db.getRepository(WorkflowStep).update({ id: (await at.pick(run)).id }, { status: "running", updatedAt: new Date(at.f.clock.now) });
    await wentDown(run);
    const [lost] = await leases(at, run);
    expect([(await at.pick(run)).status, typeof lost]).toEqual(["running", "string"]);
    // The sweep takes a step back that nobody has looked at for two minutes.
    for (let n = 0; n < 3; n++) {
      await at.beat(host);
      await at.sweep();
    }
    const step = await at.pick(run);
    expect([step.status, step.output?.sessionKey, step.output?.openFailed]).toEqual(["succeeded", alive(host)[0]!.id, undefined]);
    expect([alive(host).length, at.asked.length, await leases(at, run)]).toEqual([1, open ? 1 : 0, [step.output?.leaseId as string]]);
  });

  it("[TC-PDAUTO-800] a session that another step of the run took is left to it, however long the wait", async () => {
    const at = await openFleet();
    const host = at.add(A, { live: [live("free")] });
    await at.beat(host);
    const second: Json = { id: "second", type: "session.pick", config: { want: "shell" } };
    const run = await at.start(await at.save({ open: undefined, maxPerHost: undefined }, { nodes: [second], edges: [["pick", "second"]] }));
    const first = (await at.pick(run)).output?.leaseId as string;
    for (let n = 0; n < 6; n++) await at.beat(host, 30 * SECOND);
    expect([(await at.f.steps(run)).get("second")?.status, await leases(at, run)]).toEqual(["waiting", [first]]);
  });
});
