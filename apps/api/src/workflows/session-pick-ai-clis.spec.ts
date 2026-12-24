import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import type { AiCliNotReady } from "../ai-cli-installs/ai-cli-readiness";
import { cleanEngineRuns } from "./engine-run.fixture";
import { live, openFleet, stopOpenFleets, type OpenFleet } from "./open-session.fixture";

/** `session.pick` and the AI CLIs whose version is set: a host waits until its CLI is there and signed in. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";

async function fleet(): Promise<{ at: OpenFleet; notReady: Map<string, AiCliNotReady>; asked: string[] }> {
  const notReady = new Map<string, AiCliNotReady>();
  const asked: string[] = [];
  const at = await openFleet({ aiClisNotReady: async (_organizationId, programId) => { asked.push(programId); return notReady; } });
  return { at, notReady, asked };
}
const START = { want: "shell", program: "claude" };

describe("a host whose AI CLI is not ready is passed over", () => {
  it("[TC-PDAUTO-825] it is not taken and says why, and another is", async () => {
    for (const reason of ["program-installing", "program-signed-out"] as const) {
      const { at, notReady } = await fleet();
      for (const id of [A, B]) await at.beat(at.add(id, { live: [live("w1")] }));
      notReady.set(A, reason);
      const step = await at.pick(await at.start(await at.save({ ...START, open: false })));
      expect(step).toMatchObject({ status: "succeeded", output: { hostId: B, skipped: [{ hostId: A, reason, sessions: [] }] } });
      notReady.set(B, reason);
      const next = await at.pick(await at.start(await at.save({ ...START, open: true })));
      expect([next.status, (next.output?.skipped as { reason: string }[]).map((one) => one.reason), at.asked]).toEqual(["waiting", [reason, reason], []]);
    }
  });

  it("[TC-PDAUTO-825] the step goes on by itself when it is", async () => {
    const { at, notReady } = await fleet();
    await at.beat(at.add(A, { live: [live("w1")] }));
    notReady.set(A, "program-installing");
    const run = await at.start(await at.save({ ...START, open: false }));
    expect((await at.pick(run)).status).toBe("waiting");
    notReady.set(A, "program-signed-out");
    await at.f.engine.noteHostEvent({ type: "host.ai-clis-changed", hostId: A });
    await at.settle();
    expect(await at.pick(run)).toMatchObject({ status: "waiting", output: { skipped: [{ hostId: A, reason: "program-signed-out" }] } });
    notReady.clear();
    // Nothing else happens: no report of the host and no sweep.
    await at.f.engine.noteHostEvent({ type: "host.ai-clis-changed", hostId: A });
    await at.settle();
    expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { hostId: A, sessionName: "w1" } });
  });

  it("[TC-PDAUTO-824] a pick that starts no CLI asks nothing, and one on a server without them is as before", async () => {
    const { at, notReady, asked } = await fleet();
    await at.beat(at.add(A, { live: [live("w1")] }));
    notReady.set(A, "program-signed-out");
    const step = await at.pick(await at.start(await at.save({ want: "idle", program: "claude", open: false })));
    expect([step.output, asked]).toMatchObject([{ skipped: [{ hostId: A, reason: "no-session" }] }, []]);
    const plain = await openFleet();
    await plain.beat(plain.add(A, { live: [live("w1")] }));
    expect(await plain.pick(await plain.start(await plain.save({ ...START, open: false })))).toMatchObject({ status: "succeeded", output: { hostId: A } });
  });
});
