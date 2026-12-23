import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, ORG, type Json } from "./engine-run.fixture";
import { alive, openFleet, stopOpenFleets, type FakeHost, type OpenFleet } from "./open-session.fixture";

/** A person who types between the last report and the end of a session a run opened: only its host sees that. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const BY = { id: "owner", name: "Owner" };
const ASK: Json = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }, { id: "no", label: "No" }] } };
const AFTER = {
  nodes: [ASK, { id: "bad", type: "host.exec", config: { command: "bad", session: "pick" } }],
  edges: [["pick", "ask"], ["ask", "bad", "no"]] as Array<[string, string, string?]>,
};

/** A run that holds the session it opened, on a host that will find it typed in when it is asked to end it. */
async function holding(): Promise<{ at: OpenFleet; host: FakeHost; run: string }> {
  const at = await openFleet();
  const host = at.add(A, { endsWith: "SESSION_TYPED" });
  await at.beat(host);
  at.f.answers.set("bad", { exitCode: 1 });
  const run = await at.start(await at.save({}, AFTER));
  expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { opened: true } });
  return { at, host, run };
}
const endsOf = async (at: OpenFleet, run: string) => [(await at.run(run)).status, (await at.pick(run)).output?.sessionEnd, alive(at.hosts[0]!).length, await at.remembered()];
const saidEnded = (at: OpenFleet) => at.audits.filter(({ action }) => action === "workflow.session.ended").length;

describe("[TC-PDAUTO-804] a host that finds the session typed in as it is to end it", () => {
  it("[TC-PDAUTO-804] it is that person's: noted, its place given back, and never asked for again", async () => {
    const { at, host, run } = await holding();
    await at.answer(run);
    expect(at.ended.length).toBe(1);
    expect(await endsOf(at, run)).toEqual(["succeeded", "kept: typed", 1, 0]);
    // Nothing was ended, and nothing of the try holds the session from the person in it.
    expect([saidEnded(at), await at.dispatches.leasesOfRun(ORG, run), (await at.view(host)).sessions[0]?.automation?.lease ?? null]).toEqual([0, [], null]);
    // Not even once the host would end it, as an agent that started again and forgot the typing.
    host.endsWith = null;
    at.f.restart();
    for (let n = 0; n < 3; n++) await at.sweep();
    expect([at.ended.length, alive(host).length]).toEqual([1, 1]);
  });

  it("[TC-PDAUTO-804] also when the failed run is tried again and succeeds", async () => {
    const { at, host, run } = await holding();
    host.live[0]!.state = "shell";
    await at.answer(run, "no");
    expect(await endsOf(at, run)).toEqual(["failed", "kept: typed", 1, 0]);
    host.endsWith = null;
    at.f.answers.set("bad", { exitCode: 0 });
    const bad = (await at.f.steps(run)).get("bad")!;
    await at.f.engine.retryStep(await at.run(run), bad, (await at.run(run)).revision, BY);
    await at.settle();
    for (let n = 0; n < 2; n++) await at.sweep();
    expect([(await at.run(run)).status, at.ended.length, alive(host).length]).toEqual(["succeeded", 1, 1]);
  });

  it("[TC-PDAUTO-804] a refusal that is nobody's typing is said once and asked again", async () => {
    const { at, host, run } = await holding();
    host.endsWith = "SESSION_TIMEOUT";
    await at.answer(run);
    for (let n = 0; n < 2; n++) await at.sweep();
    expect([at.ended.length, saidEnded(at), ...(await endsOf(at, run))]).toEqual([3, 1, "succeeded", undefined, 1, 1]);
  });
});
