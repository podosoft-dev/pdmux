import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns } from "./engine-run.fixture";
import { alive, live, openFleet, stopOpenFleets, type OpenFleet } from "./open-session.fixture";

/** `session.pick` with `open` and the credentials of the hosts: none is opened where one has not arrived. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";

async function fleet(): Promise<{ at: OpenFleet; notReady: Map<string, "CREDENTIALS_PENDING" | "CREDENTIALS_FAILED">; asked: string[][] }> {
  const notReady = new Map<string, "CREDENTIALS_PENDING" | "CREDENTIALS_FAILED">();
  const asked: string[][] = [];
  const at = await openFleet({ credentialsNotReady: async (_organizationId, hostIds) => {
    asked.push([...hostIds]);
    return new Map([...notReady].filter(([id]) => hostIds.includes(id)));
  } });
  return { at, notReady, asked };
}

describe("a session is opened only on a host that has its credentials", () => {
  it("[TC-PDAUTO-806] one that still waits for them is not opened on, and the step says so", async () => {
    const { at, notReady } = await fleet();
    await at.beat(at.add(A));
    notReady.set(A, "CREDENTIALS_PENDING");
    const step = await at.pick(await at.start(await at.save()));
    expect([step.status, at.asked]).toEqual(["waiting", []]);
    expect(step.output).toMatchObject({ skipped: [{ hostId: A, reason: "CREDENTIALS_PENDING" }] });
  });

  it("[TC-PDAUTO-807] goes on by itself once they have arrived", async () => {
    const { at, notReady } = await fleet();
    const host = at.add(A);
    await at.beat(host);
    notReady.set(A, "CREDENTIALS_PENDING");
    const run = await at.start(await at.save());
    expect((await at.pick(run)).status).toBe("waiting");
    notReady.clear();
    // Nothing else happens: no report of the host and no sweep.
    at.f.engine.noteHostEvent({ type: "host.credentials-changed", hostId: A });
    await at.settle();
    expect([await at.pick(run), alive(host).length]).toMatchObject([{ status: "succeeded", output: { hostId: A, opened: true } }, 1]);
  });

  it("[TC-PDAUTO-807] one whose delivery fails is passed over for another", async () => {
    const { at, notReady } = await fleet();
    await at.beat(at.add(A));
    await at.beat(at.add(B));
    notReady.set(A, "CREDENTIALS_FAILED");
    const step = await at.pick(await at.start(await at.save()));
    expect(step).toMatchObject({ status: "succeeded", output: { hostId: B, opened: true } });
    notReady.set(B, "CREDENTIALS_FAILED");
    const next = await at.pick(await at.start(await at.save()));
    expect([next.status, (next.output?.skipped as { reason: string }[]).map(({ reason }) => reason)]).toEqual(["waiting", ["CREDENTIALS_FAILED", "CREDENTIALS_FAILED"]]);
  });

  it("[TC-PDAUTO-808] hosts without credentials, and steps that open nothing, are as before", async () => {
    const { at, notReady, asked } = await fleet();
    await at.beat(at.add(A));
    // Without `open` nobody is asked, and a session that is there is taken whatever the credentials are.
    notReady.set(A, "CREDENTIALS_PENDING");
    const waits = await at.pick(await at.start(await at.save({ open: false })));
    expect(waits.output).toEqual({ skipped: [{ hostId: A, hostLabel: "host-1", reason: "no-session", sessions: [] }] });
    expect(asked).toEqual([]);

    const free = await fleet();
    free.notReady.set(A, "CREDENTIALS_PENDING");
    await free.at.beat(free.at.add(A, { live: [live("w1")] }));
    expect((await free.at.pick(await free.at.start(await free.at.save()))).output).toMatchObject({ sessionName: "w1" });

    const plain = await fleet();
    await plain.at.beat(plain.at.add(A));
    expect(await plain.at.pick(await plain.at.start(await plain.at.save()))).toMatchObject({ status: "succeeded", output: { opened: true } });
  });
});
