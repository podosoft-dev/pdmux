import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns } from "./engine-run.fixture";
import { alive, stopOpenFleets } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";

/** A pick that names an AI and opens its session, on hosts whose credentials have not arrived. */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";

async function fleet(): Promise<{ at: AiFleet; notReady: Map<string, "CREDENTIALS_PENDING" | "CREDENTIALS_FAILED"> }> {
  const notReady = new Map<string, "CREDENTIALS_PENDING" | "CREDENTIALS_FAILED">();
  const at = await aiFleet(undefined, { credentialsNotReady: async (_organizationId, hostIds) => new Map([...notReady].filter(([id]) => hostIds.includes(id))) });
  return { at, notReady };
}
const passed = (output: Record<string, unknown> | null): string[] => (output?.aiPassed as Array<{ name: string; why: string }>).map(({ name, why }) => `${name} ${why}`);

describe("[TC-PDAUTO-807] an AI on a host that waits for its credentials", () => {
  for (const whenBusy of ["wait", "next"]) for (const why of ["CREDENTIALS_PENDING", "CREDENTIALS_FAILED"] as const) {
    it(`[TC-PDAUTO-807] is waited for and not called used up (${whenBusy}, ${why}), and is started once they are there`, async () => {
      const { at, notReady } = await fleet();
      const host = await at.host(A, 0);
      for (const key of ["one", "two"]) await at.ai(key);
      await at.list("hard", ["one", "two"], { whenBusy, whenNone: "stop" });
      notReady.set(A, why);
      const run = await at.start(await at.flow("hard", { open: true, maxPerHost: 2 }));
      const waits = await at.pick(run);
      expect([waits.status, waits.code, passed(waits.output), at.asked]).toEqual(["waiting", null, whenBusy === "wait" ? ["one busy"] : ["one busy", "two busy"], []]);
      expect(waits.output).toMatchObject({ skipped: [{ hostId: A, reason: why }] });
      // It keeps no place of an AI meanwhile.
      expect(await at.slots("ai:")).toEqual([]);
      notReady.clear();
      at.f.engine.noteHostEvent({ type: "host.credentials-changed", hostId: A });
      await at.settle();
      expect([await at.pick(run), alive(host).length]).toMatchObject([{ status: "succeeded", output: { hostId: A, opened: true, ai: { name: "one" } } }, 1]);
    });
  }

  it("[TC-PDAUTO-807] is used on the other host that has them", async () => {
    const { at, notReady } = await fleet();
    await at.host(A, 0);
    await at.host(B, 0);
    await at.ai("one");
    notReady.set(A, "CREDENTIALS_PENDING");
    expect(await at.pick(await at.start(await at.flow("one", { open: true, maxPerHost: 2 })))).toMatchObject({ status: "succeeded", output: { hostId: B, ai: { name: "one" }, aiPassed: [] } });
  });
});
