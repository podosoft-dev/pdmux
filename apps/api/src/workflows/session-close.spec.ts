import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { Host } from "../hosts/host.entity";
import type { HostSession } from "../terminal/session-renames";
import { cleanEngineRuns, ORG, OWNER, type Json } from "./engine-run.fixture";
import { alive, live, openFleet, stopOpenFleets, type FakeHost, type OpenFleet } from "./open-session.fixture";
import { verdictOn } from "./session-close";
import type { WorkflowRunStatus } from "./workflow.entity";

/** What becomes of the session a run opened itself, once the run is over. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const BY = { id: "owner", name: "Owner" };
const ASK: Json = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }, { id: "no", label: "No" }, { id: "you", label: "You" }] } };
const AFTER = {
  nodes: [ASK, { id: "bad", type: "host.exec", config: { command: "bad", session: "pick" } }, { id: "hand", type: "handoff", config: { message: "Yours" } }],
  edges: [["pick", "ask"], ["ask", "bad", "no"], ["ask", "hand", "you"]] as Array<[string, string, string?]>,
};

/** A run that holds the session it opened and waits for a person. */
async function holding(config: Json = {}): Promise<{ at: OpenFleet; host: FakeHost; run: string }> {
  const at = await openFleet();
  const host = at.add(A);
  await at.beat(host);
  at.f.answers.set("bad", { exitCode: 1 });
  const run = await at.start(await at.save(config, AFTER));
  expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { opened: true } });
  return { at, host, run };
}

const endsOf = async (at: OpenFleet, run: string) => [(await at.run(run)).status, (await at.pick(run)).output?.sessionEnd, alive(at.hosts[0]!).length, await at.remembered()];

describe("[TC-PDAUTO-765] a run that succeeded ends the session it opened", () => {
  it.each(["shell", "idle"])("[TC-PDAUTO-765] in state %s", async (state) => {
    const { at, host, run } = await holding();
    Object.assign(host.live[0]!, { state, ...(state === "idle" ? { profile: "claude" } : {}) });
    const name = host.live[0]!.name;
    await at.answer(run);
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended", 0, 0]);
    expect(at.ended).toEqual([name]);
    expect(at.audits.filter(({ action }) => action === "workflow.session.ended")).toMatchObject([{ actorId: "owner", targetId: A, metadata: { runId: run, name, code: null } }]);
  });

  it("[TC-PDAUTO-765] nobody else picks it while the host stops it", async () => {
    const { at, host, run } = await holding();
    await at.f.db.getRepository(Host).insert({ id: A, organizationId: ORG, label: "host-1" });
    await at.dispatches.setEnabled(ORG, A, { backend: "native", sessionKey: host.live[0]!.id }, true, { id: "owner", name: "Owner", by: "person" });
    const next = await at.start(await at.save({ open: false }));
    await at.answer(run);
    await at.beat(host, 500);
    expect([host.live.length, alive(host).length, (await at.pick(next)).status]).toEqual([1, 0, "waiting"]);
  });

  it("[TC-PDAUTO-765] not while the run goes on, whatever the sweep finds", async () => {
    const { at, run } = await holding();
    for (let n = 0; n < 3; n++) await at.sweep();
    expect([at.ended, await at.remembered(), (await at.run(run)).status]).toEqual([[], 1, "running"]);
  });

  it("[TC-PDAUTO-765] a lost job is found by the sweep", async () => {
    const { at, run } = await holding();
    at.f.lost.job = "pdmux.flow.sessions";
    await at.answer(run);
    expect(at.ended).toEqual([]);
    at.f.lost.job = null;
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended", 0, 0]);
  });
});

describe("[TC-PDAUTO-766] a run that failed or was cancelled", () => {
  const over = async (at: OpenFleet, run: string, how: string): Promise<void> => {
    if (how === "failed") return at.answer(run, "no");
    await at.f.engine.cancel(await at.run(run), BY);
    await at.settle();
  };
  it.each(["failed", "cancelled"])("[TC-PDAUTO-766] %s: an empty shell is ended", async (how) => {
    const { at, run } = await holding();
    await over(at, run, how);
    expect(await endsOf(at, run)).toEqual([how, "ended", 0, 0]);
  });
  it.each(["failed", "cancelled"])("[TC-PDAUTO-766] %s: one with an AI CLI in it stays", async (how) => {
    const { at, host, run } = await holding();
    Object.assign(host.live[0]!, { state: "idle", profile: "claude" });
    await at.beat(host);
    await over(at, run, how);
    expect(await endsOf(at, run)).toEqual([how, "kept: in-use", 1, 1]);
    expect(at.ended).toEqual([]);
  });
});

describe("[TC-PDAUTO-767] what a person uses stays", () => {
  const seconds = (at: OpenFleet): number => Math.floor(at.f.clock.now / 1000);
  it.each([
    ["typed", (at: OpenFleet) => ({ typedAt: seconds(at) })],
    ["typed", (at: OpenFleet) => ({ answeredAt: seconds(at) })],
    ["watched", () => ({ attached: 1 })],
  ] as const)("[TC-PDAUTO-767] kept: %s", async (why, change) => {
    const { at, host, run } = await holding();
    Object.assign(host.live[0]!, change(at));
    await at.beat(host);
    await at.answer(run);
    expect(await endsOf(at, run)).toEqual(["succeeded", `kept: ${why}`, 1, 0]);
    await at.sweep();
    expect(at.ended).toEqual([]);
  });

  it("[TC-PDAUTO-767] also when they came to it only after the host's last report", async () => {
    const { at, host, run } = await holding();
    host.onReport = () => Object.assign(host.live[0]!, { typedAt: seconds(at) });
    await at.answer(run);
    expect(await endsOf(at, run)).toEqual(["succeeded", "kept: typed", 1, 0]);
    expect(at.ended).toEqual([]);
  });

  it("[TC-PDAUTO-767] a run handed to a person leaves its session, an empty shell too", async () => {
    const { at, run } = await holding();
    await at.answer(run, "you");
    expect(await endsOf(at, run)).toEqual(["handed-over", "kept: handed-over", 1, 0]);
    expect(at.ended).toEqual([]);
  });

  it("[TC-PDAUTO-767] nothing is ended while the host does not say whether somebody typed", async () => {
    const { at, host, run } = await holding();
    host.live[0]!.lastOutputAt = undefined;
    await at.beat(host);
    await at.answer(run);
    await at.sweep();
    expect([at.ended, alive(host).length, await at.remembered()]).toEqual([[], 1, 1]);
    host.live[0]!.lastOutputAt = seconds(at);
    await at.beat(host);
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended", 0, 0]);
  });

  const session = (extra: Partial<HostSession> = {}, activity: Partial<NonNullable<HostSession["activity"]>> = {}): HostSession => ({
    name: "flow-1", backend: "native", sessionId: A, attached: 0, windows: 1, createdAt: 1, activity: { state: "shell", source: "process", lastOutputAt: 1, ...activity },
    automation: { enabled: true, enabledFrom: "organization", wakeOnNotes: false, wakeOnNotesFrom: "organization", lease: null, pending: null }, ...extra,
  }) as HostSession;
  const automation = (extra: object): Partial<HostSession> => ({ automation: { ...session().automation!, ...extra } } as Partial<HostSession>);
  it.each([
    ["an empty shell", session(), "succeeded", { act: "end" }],
    ["no state", session({ activity: undefined } as never), "succeeded", { act: "later" }],
    ["held by somebody", session(automation({ lease: { leaseId: "x" } })), "succeeded", { act: "keep", why: "held" }],
    ["input switched off for it", session(automation({ enabled: false, enabledFrom: "session" })), "succeeded", { act: "keep", why: "switched-off" }],
    ["input off for all", session(automation({ enabled: false })), "succeeded", { act: "later" }],
    ["input on its way", session(automation({ pending: { id: "x" } })), "failed", { act: "later" }],
    ["a program after a failure", session({}, { state: "program" }), "failed", { act: "keep", why: "in-use" }],
  ] as Array<[string, HostSession, WorkflowRunStatus, object]>)("[TC-PDAUTO-767] %s", (_what, one, status, verdict) => {
    expect(verdictOn(one, { status, released: false })).toEqual(verdict as never);
  });
  it("[TC-PDAUTO-767] one the run gave back before its end is ended only as an empty shell", () => {
    expect(verdictOn(session(), { status: "succeeded", released: true })).toEqual({ act: "end" });
    expect(verdictOn(session({}, { state: "idle" }), { status: "succeeded", released: true })).toEqual({ act: "keep", why: "in-use" });
  });
});

describe("[TC-PDAUTO-768] only what the run opened itself", () => {
  it("[TC-PDAUTO-768] a session that was there already stays, also with `open` on", async () => {
    const at = await openFleet();
    const host = at.add(A, { live: [live("w1")] });
    await at.beat(host);
    const run = await at.start(await at.save());
    expect((await at.pick(run)).output?.sessionName).toBe("w1");
    await at.answer(run);
    await at.sweep();
    expect([at.ended, alive(host).length]).toEqual([[], 1]);
  });

  it("[TC-PDAUTO-768] the shell that a restart of the machine put in its place stays", async () => {
    const { at, host, run } = await holding();
    host.live[0]!.createdAt += 60;
    await at.beat(host);
    await at.answer(run);
    expect(await endsOf(at, run)).toEqual(["succeeded", "kept: another", 1, 0]);
    expect(at.ended).toEqual([]);
  });

  it("[TC-PDAUTO-768] a run that goes on in the session of an earlier one does not end it", async () => {
    const { at, host, run } = await holding();
    Object.assign(host.live[0]!, { state: "idle", profile: "claude" });
    await at.beat(host);
    await at.answer(run, "no");
    at.f.answers.set("bad", { exitCode: 0 });
    const ended = await at.run(run);
    const next = await at.f.service.continueRun(ended.organizationId, run, OWNER, { nodeId: "bad", confirm: true });
    await at.settle();
    expect([(await at.run(next.id)).status, (await at.pick(next.id)).output?.opened]).toEqual(["succeeded", true]);
    await at.sweep();
    expect([at.ended, alive(host).length]).toEqual([[], 1]);
  });
});

describe("[TC-PDAUTO-769] an ending that did not work is tried again", () => {
  it("[TC-PDAUTO-769] the host does not answer, then does", async () => {
    const { at, host, run } = await holding();
    host.endsWith = "SESSION_TIMEOUT";
    await at.answer(run);
    expect([at.ended.length, alive(host).length, await at.remembered()]).toEqual([1, 1, 1]);
    expect(at.audits.find(({ action }) => action === "workflow.session.ended")?.metadata).toMatchObject({ code: "SESSION_TIMEOUT" });
    // The session is free again in between: nothing of the try holds it.
    expect(await at.dispatches.leasesOfRun(ORG, run)).toEqual([]);
    host.endsWith = null;
    at.f.restart();
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended", 0, 0]);
  });

  it("[TC-PDAUTO-769] a host that goes on refusing is said once, and an owner who may not end it is not asked for again", async () => {
    const { at, host, run } = await holding();
    host.endsWith = "SESSION_TIMEOUT";
    await at.answer(run);
    for (let n = 0; n < 3; n++) await at.sweep();
    expect([at.ended.length, at.audits.filter(({ action }) => action === "workflow.session.ended").length]).toEqual([4, 1]);
    host.endsWith = "FORBIDDEN";
    for (let n = 0; n < 3; n++) await at.sweep();
    expect([at.ended.length, ...(await endsOf(at, run))]).toEqual([5, "succeeded", "kept: no-authority", 1, 0]);
  });

  it("[TC-PDAUTO-769] the host is away, comes back, and the session is ended then", async () => {
    const { at, host, run } = await holding();
    host.online = false;
    await at.answer(run);
    await at.sweep();
    expect([at.ended, await at.remembered()]).toEqual([[], 1]);
    host.online = true;
    await at.beat(host);
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended", 0, 0]);
  });

  it("[TC-PDAUTO-769] a session that is gone already needs no ending", async () => {
    const { at, host, run } = await holding();
    host.live = [];
    await at.answer(run);
    await at.beat(host);
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "gone", 0, 0]);
    expect(at.ended).toEqual([]);
  });

  it("[TC-PDAUTO-769] a run tried again meanwhile keeps its session", async () => {
    const { at, host, run } = await holding();
    host.silent = true;
    await at.answer(run, "no");
    at.f.answers.set("bad", { exitCode: 0 });
    const ended = await at.run(run);
    host.onReport = null;
    await at.f.engine.retryStep(ended, (await at.f.steps(run)).get("bad")!, ended.revision, BY);
    await at.f.engine.settleSessions({ runId: run });
    expect(at.ended).toEqual([]);
    await at.settle();
    host.silent = false;
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended", 0, 0]);
  });
});
