import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, OWNER, type Json } from "./engine-run.fixture";
import { alive, MINUTE, openFleet, stopOpenFleets, type FakeHost, type OpenFleet } from "./open-session.fixture";

/** Sessions that runs opened and left behind count toward `maxPerHost` for as long as they are there. */

setDefaultTimeout(30_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const BY = { id: "owner", name: "Owner" };
const ASK: Json = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }, { id: "no", label: "No" }] } };
const AFTER = { nodes: [ASK, { id: "bad", type: "host.exec", config: { command: "bad", session: "pick" } }], edges: [["pick", "ask"], ["ask", "bad", "no"]] as Array<[string, string, string?]> };
const reasons = async (at: OpenFleet, run: string): Promise<unknown[]> => ((await at.pick(run)).output?.skipped as Array<{ reason: string }>).map(({ reason }) => reason);

/** A workflow with one session per host whose run failed with an AI CLI in the session it opened. */
async function failed(maxPerHost = 1): Promise<{ at: OpenFleet; host: FakeHost; id: string; run: string }> {
  const at = await openFleet();
  const host = at.add(A);
  await at.beat(host);
  at.f.answers.set("bad", { exitCode: 1 });
  const id = await at.save({ maxPerHost }, AFTER);
  const run = await at.start(id);
  await fail(at, host, run);
  return { at, host, id, run };
}
async function fail(at: OpenFleet, host: FakeHost, run: string): Promise<void> {
  Object.assign(alive(host).at(-1)!, { state: "idle", profile: "claude" });
  await at.beat(host);
  await at.answer(run, "no");
  expect((await at.run(run)).status).toBe("failed");
}

describe("[TC-PDAUTO-781] a session left behind keeps its place", () => {
  it("[TC-PDAUTO-781] the same failure five times over leaves no more than the limit, and the wait says why", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    at.f.answers.set("bad", { exitCode: 1 });
    const id = await at.save({ maxPerHost: 2 }, AFTER);
    const ended: string[] = [];
    let last = "";
    for (let n = 0; n < 5; n++) {
      last = await at.start(id);
      if ((await at.pick(last)).status === "succeeded") await fail(at, host, last);
      await at.sweep();
      ended.push((await at.run(last)).status);
    }
    expect([alive(host).length, at.asked.length, await at.remembered()]).toEqual([2, 2, 2]);
    expect(ended).toEqual(["failed", "failed", "running", "running", "running"]);
    expect([(await at.pick(last)).status, await reasons(at, last)]).toEqual(["waiting", ["sessions-left"]]);
  });

  it("[TC-PDAUTO-781] so do sessions that never became ready", async () => {
    const at = await openFleet();
    const host = at.add(A, { opensIn: "program" });
    await at.beat(host);
    const run = await at.start(await at.save({ maxPerHost: 2 }));
    for (let n = 0; n < 40; n++) await at.beat(host, MINUTE / 2);
    expect([alive(host).length, (await at.pick(run)).status, await reasons(at, run)]).toEqual([2, "waiting", ["sessions-left"]]);
  });

  it("[TC-PDAUTO-781] a session in use by a run counts once, and the wait for it says that it is in use", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    const id = await at.save({ maxPerHost: 2 });
    const runs = [await at.start(id), await at.start(id), await at.start(id)];
    await at.beat(host);
    expect(await Promise.all(runs.map(async (run) => (await at.pick(run)).status))).toEqual(["succeeded", "succeeded", "waiting"]);
    expect(await reasons(at, runs[2]!)).toEqual(["host-limit"]);
  });

  it("[TC-PDAUTO-781] one that is being opened is in use: it stands in no way of its own step, and others wait for it", async () => {
    const at = await openFleet();
    const host = at.add(A, { opens: "unsent" });
    await at.beat(host);
    const id = await at.save({ maxPerHost: 1 });
    const runs = [await at.start(id), await at.start(id)];
    await at.beat(host, 1_000);
    expect([(await at.pick(runs[0]!)).output?.opening !== undefined, await reasons(at, runs[0]!), await reasons(at, runs[1]!)]).toEqual([true, ["no-session"], ["host-limit"]]);
  });

  it("[TC-PDAUTO-781] the place is free once the program ended, also while somebody only looks", async () => {
    const { at, host, id } = await failed();
    host.live[0]!.attached = 1;
    await at.beat(host);
    await at.sweep();
    const next = await at.start(id);
    expect([await reasons(at, next), await at.remembered()]).toEqual([["sessions-left"], 1]);
    Object.assign(host.live[0]!, { state: "shell", profile: undefined, attached: 0 });
    await at.beat(host);
    await at.sweep();
    await at.beat(host);
    await at.beat(host);
    expect([(await at.pick(next)).status, at.ended.length, alive(host).length]).toEqual(["succeeded", 1, 1]);
  });

  it("[TC-PDAUTO-781] one a person went on in is theirs, and gives its place back", async () => {
    const { at, host, id } = await failed();
    const next = await at.start(id);
    host.live[0]!.typedAt = Math.floor(at.f.clock.now / 1000);
    await at.beat(host);
    await at.sweep();
    await at.beat(host);
    expect([(await at.pick(next)).status, at.ended, alive(host).length]).toEqual(["succeeded", [], 2]);
  });

  it("[TC-PDAUTO-781] the run itself, tried again or continued, gets its own session back", async () => {
    for (const how of ["retry", "continue"]) {
      const { at, host, run } = await failed();
      at.f.answers.set("bad", { exitCode: 0 });
      const ended = await at.run(run);
      if (how === "retry") await at.f.engine.retryStep(ended, (await at.f.steps(run)).get("bad")!, ended.revision, BY);
      const goesOn = how === "retry" ? run : (await at.f.service.continueRun(ended.organizationId, run, OWNER, { nodeId: "bad", confirm: true })).id;
      await at.settle();
      expect([(await at.run(goesOn)).status, at.asked.length]).toEqual(["succeeded", 1]);
      await at.sweep();
      expect([alive(host).length, await at.remembered()]).toEqual(how === "retry" ? [0, 0] : [1, 1]);
      stopOpenFleets();
    }
  });
});

describe("[TC-PDAUTO-792] as one run follows another", () => {
  it("[TC-PDAUTO-792] a session that is being ended keeps its place until its host no longer has it", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    const id = await at.save({ maxPerHost: 1 });
    const [first, next] = [await at.start(id), await at.start(id)];
    await at.answer(first);
    expect([(await at.pick(first)).output?.sessionEnd, at.ended.length, host.live.length]).toEqual(["ended", 1, 1]);
    // The host takes its time to stop it, and reports meanwhile.
    host.live[0]!.goneAt = at.f.clock.now + 4_000;
    for (let n = 0; n < 3; n++) {
      await at.beat(host, 1_000);
      expect([at.asked.length, (await at.pick(next)).status, await reasons(at, next)]).toEqual([1, "waiting", ["sessions-left"]]);
    }
    // The report without it is enough: nobody waits for the next sweep.
    await at.beat(host, 1_000);
    expect([at.asked.length, host.live.length, await at.remembered()]).toEqual([2, 1, 1]);
    await at.beat(host, 1_000);
    expect([(await at.pick(next)).status, (await at.pick(first)).output?.sessionEnd, at.ended.length]).toEqual(["succeeded", "ended", 1]);
  });

  it("[TC-PDAUTO-792] one that its host did not end after all is ended again", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    await at.answer(await at.start(await at.save()));
    host.live[0]!.goneAt = undefined;
    await at.beat(host);
    await at.sweep();
    await at.sweep();
    expect(at.ended.length).toBe(2);
    await at.beat(host);
    await at.sweep();
    expect([host.live.length, await at.remembered()]).toEqual([0, 0]);
  });
});

describe("[TC-PDAUTO-793] the audit log has one entry for each session that was opened", () => {
  const opened = (at: OpenFleet) => at.audits.filter(({ action, metadata }) => action === "workflow.session.opened" && metadata?.code === null);

  it.each(["ok", "never", "lost"])("[TC-PDAUTO-793] also when the server stops before the host answers (%s)", async (opens) => {
    const at = await openFleet();
    const host = at.add(A, { opens });
    await at.beat(host);
    const run = await at.start(await at.save());
    at.f.restart();
    await at.sweep();
    await at.beat(host);
    const step = await at.pick(run);
    expect(step.status).toBe("succeeded");
    expect(opened(at)).toMatchObject([{ actorId: "owner", targetId: A, metadata: { runId: run, nodeId: "pick", name: step.output?.sessionName, sessionKey: step.output?.sessionKey } }]);
    await at.answer(run);
    await at.beat(host);
    expect(opened(at).length).toBe(1);
  });

  it("[TC-PDAUTO-793] also of one that no step took, for its run was cancelled meanwhile", async () => {
    const at = await openFleet();
    const host = at.add(A, { opens: "never" });
    await at.beat(host);
    const run = await at.start(await at.save());
    at.f.restart();
    await at.f.engine.cancel(await at.run(run), BY);
    await at.beat(host);
    for (let n = 0; n < 3; n++) await at.sweep();
    expect([at.ended.length, opened(at).length]).toEqual([1, 1]);
  });
});
