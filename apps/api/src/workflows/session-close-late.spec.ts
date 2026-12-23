import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, OWNER, type Json } from "./engine-run.fixture";
import { alive, MINUTE, openFleet, stopOpenFleets, type FakeHost, type OpenFleet } from "./open-session.fixture";

/** `closeLeftAfterHours`: a session that a failed or cancelled run left with a program in it is ended once it was left for that long. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const HOUR = 60 * MINUTE;
const ASK: Json = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }, { id: "no", label: "No" }, { id: "hand", label: "Hand" }] } };
const AFTER = {
  nodes: [ASK, { id: "bad", type: "host.exec", config: { command: "bad", session: "pick" } }, { id: "over", type: "handoff", config: { message: "Yours" } }],
  edges: [["pick", "ask"], ["ask", "bad", "no"], ["ask", "over", "hand"]] as Array<[string, string, string?]>,
};

/** A run that failed, or was cancelled, with an AI CLI in the session it opened. */
async function left(config: Json = {}, how: "failed" | "cancelled" = "failed"): Promise<{ at: OpenFleet; host: FakeHost; id: string; run: string; wait: (ms: number) => Promise<void> }> {
  const at = await openFleet();
  const host = at.add(A);
  await at.beat(host);
  at.f.answers.set("bad", { exitCode: 1 });
  const id = await at.save({ maxPerHost: 1, ...config }, AFTER);
  const run = await at.start(id);
  Object.assign(alive(host)[0]!, { state: "idle", profile: "claude" });
  await at.beat(host);
  if (how === "failed") await at.answer(run, "no");
  else {
    await at.f.engine.cancel(await at.run(run), { id: "owner", name: "Owner" });
    await at.settle();
  }
  expect([(await at.run(run)).status, (await at.pick(run)).output?.sessionEnd]).toEqual([how, "kept: in-use"]);
  /** The time passes, with the host still there, and the sweep looks. */
  const wait = async (ms: number): Promise<void> => {
    await at.beat(host, ms);
    await at.sweep();
  };
  return { at, host, id, run, wait };
}
const endsOf = async (at: OpenFleet, run: string) => [(await at.pick(run)).output?.sessionEnd, at.ended.length, await at.remembered()];

describe("[TC-PDAUTO-788] a session left behind is ended after its time", () => {
  it.each(["failed", "cancelled"] as const)("[TC-PDAUTO-788] %s: a day after the run's end, said in the audit log, and its place is free", async (how) => {
    const { at, host, id, run, wait } = await left({}, how);
    const over = (await at.run(run)).finishedAt!.getTime();
    expect((await at.pick(run)).output?.sessionEndsAt).toBe(new Date(over + 24 * HOUR).toISOString());
    await wait(24 * HOUR - 5 * MINUTE);
    const next = await at.start(id);
    expect([await endsOf(at, run), (await at.pick(next)).status]).toEqual([["kept: in-use", 0, 1], "waiting"]);
    await wait(5 * MINUTE);
    expect(await endsOf(at, run)).toEqual(["ended-late", 1, 0]);
    expect((await at.pick(run)).output).not.toHaveProperty("sessionEndsAt");
    expect(at.audits.filter(({ action }) => action === "workflow.session.ended").map(({ metadata }) => metadata)).toMatchObject([{ runId: run, code: null, reason: "left-too-long" }]);
    await at.beat(host);
    await at.beat(host);
    expect([(await at.pick(next)).status, alive(host).length]).toEqual(["succeeded", 1]);
  });

  it("[TC-PDAUTO-788] the end of any other session names no reason", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    await at.answer(await at.start(await at.save()));
    expect(at.audits.filter(({ action }) => action === "workflow.session.ended").map(({ metadata }) => metadata)).toEqual([expect.not.objectContaining({ reason: expect.anything() })]);
  });

  it("[TC-PDAUTO-788] what an ended run's session went on to is over last: the time counts from there", async () => {
    const { at, host, run, wait } = await left();
    await wait(20 * HOUR);
    const ended = await at.run(run);
    const next = await at.f.service.continueRun(ended.organizationId, run, OWNER, { nodeId: "bad", confirm: true });
    await at.settle();
    expect((await at.run(next.id)).status).toBe("failed");
    await wait(20 * HOUR);
    expect([at.ended.length, alive(host).length]).toEqual([0, 1]);
    await wait(4 * HOUR);
    expect([at.ended.length, alive(host).length]).toEqual([1, 0]);
  });
});

describe("[TC-PDAUTO-789] one that a person uses is not", () => {
  it("[TC-PDAUTO-789] typed in after the run", async () => {
    const { at, host, run, wait } = await left();
    await at.beat(host, HOUR);
    host.live[0]!.typedAt = Math.floor(at.f.clock.now / 1000);
    await wait(MINUTE);
    host.live[0]!.typedAt = undefined;
    for (let n = 0; n < 2; n++) await wait(24 * HOUR);
    expect(await endsOf(at, run)).toEqual(["kept: typed", 0, 0]);
  });

  it("[TC-PDAUTO-789] typed in at the last moment, which only the new report says", async () => {
    const { at, host, run, wait } = await left();
    host.onReport = () => { host.live[0]!.typedAt = Math.floor(at.f.clock.now / 1000); };
    await wait(24 * HOUR);
    expect(await endsOf(at, run)).toEqual(["kept: typed", 0, 0]);
  });

  it("[TC-PDAUTO-789] sent work through pdmux", async () => {
    const { at, host, run, wait } = await left();
    await at.send(host, host.live[0]!.id, "web");
    await wait(24 * HOUR);
    expect(await endsOf(at, run)).toEqual(["kept: typed", 0, 0]);
  });

  it("[TC-PDAUTO-789] being looked at: it is ended when nobody does any more", async () => {
    const { at, host, run, wait } = await left();
    host.live[0]!.attached = 1;
    await wait(30 * HOUR);
    expect(await endsOf(at, run)).toEqual(["kept: in-use", 0, 1]);
    host.live[0]!.attached = 0;
    await wait(MINUTE);
    expect(await endsOf(at, run)).toEqual(["ended-late", 1, 0]);
  });

  it("[TC-PDAUTO-789] handed over", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    const run = await at.start(await at.save({}, AFTER));
    Object.assign(alive(host)[0]!, { state: "idle", profile: "claude" });
    await at.beat(host);
    await at.answer(run, "hand");
    await at.beat(host, 30 * HOUR);
    await at.sweep();
    expect([(await at.run(run)).status, await endsOf(at, run)]).toEqual(["handed-over", ["kept: handed-over", 0, 0]]);
  });

  it("[TC-PDAUTO-789] nothing is ended while the host does not say what goes on in it", async () => {
    const { at, host, run, wait } = await left();
    host.silent = true;
    await wait(30 * HOUR);
    expect(await endsOf(at, run)).toEqual(["kept: in-use", 0, 1]);
    host.silent = false;
    await wait(MINUTE);
    expect(await endsOf(at, run)).toEqual(["ended-late", 1, 0]);
  });
});

describe("[TC-PDAUTO-790] the time is the pick's own", () => {
  it("[TC-PDAUTO-790] a shorter one is kept to", async () => {
    const { at, run, wait } = await left({ closeLeftAfterHours: 2 });
    await wait(HOUR);
    expect(at.ended.length).toBe(0);
    await wait(HOUR);
    expect(await endsOf(at, run)).toEqual(["ended-late", 1, 0]);
  });

  it("[TC-PDAUTO-790] switched off, it stays and names no time", async () => {
    const { at, run, wait } = await left({ closeLeftAfterHours: 0 });
    expect((await at.pick(run)).output).not.toHaveProperty("sessionEndsAt");
    for (let n = 0; n < 8; n++) await wait(24 * HOUR);
    expect(await endsOf(at, run)).toEqual(["kept: in-use", 0, 1]);
  });
});

describe("[TC-PDAUTO-791] the time is not forgotten", () => {
  it("[TC-PDAUTO-791] over a restart of the server and a host that was away, and it is ended once", async () => {
    const { at, host, run, wait } = await left();
    at.f.restart();
    await wait(12 * HOUR);
    host.online = false;
    at.f.clock.now += 13 * HOUR;
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["kept: in-use", 0, 1]);
    at.f.restart();
    host.online = true;
    await at.beat(host);
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["ended-late", 1, 0]);
    for (let n = 0; n < 3; n++) await wait(MINUTE);
    expect(at.ended.length).toBe(1);
  });

  it("[TC-PDAUTO-791] nor twice when two servers look at the same moment", async () => {
    const { at, host, run } = await left();
    await at.beat(host, 24 * HOUR);
    await Promise.all([at.f.engine, at.f.beside()].map((server) => server.settleSessions({ runId: run })));
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["ended-late", 1, 0]);
  });
});
