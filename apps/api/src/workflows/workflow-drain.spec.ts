import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";

import { AppException } from "../common/app-exception";
import { DrainSwitch, NEVER_DRAINED } from "./drain-switch";
import { closeEngines, dropSchema, HOST, holding, ORG, OWNER, refusalOf, running } from "./run-places.fixture";
import { drainFixture, type DrainFixture } from "./workflow-drain.fixture";
import { WorkflowEngine } from "./workflow-engine";
import { Workflow, WorkflowRun, WorkflowStep } from "./workflow.entity";

setDefaultTimeout(20_000);
afterEach(closeEngines);
afterAll(dropSchema);

type Json = Record<string, unknown>;

const HOOK = { type: "trigger.webhook", config: {} };
const HOURLY = { type: "trigger.schedule", config: { cron: "0 * * * *" } };
const UNATTENDED = { requireStartApproval: false };
const MINUTE = 60_000;

const make = async (h: DrainFixture, definition: Json): Promise<string> => (await h.service.create(ORG, OWNER, definition)).id;
async function go(h: DrainFixture, workflowId: string): Promise<string> {
  h.clock.now += 1_000;
  const { id } = await h.service.runManual(ORG, workflowId, OWNER, {});
  await h.drain();
  return id;
}
/** A webhook's URL token, and a delivery to it. */
async function hook(h: DrainFixture, workflowId: string): Promise<(delivery: string) => Promise<{ id: string; duplicate: boolean }>> {
  const { token } = await h.service.rotateWebhook(ORG, workflowId, OWNER);
  return async (delivery) => {
    h.clock.now += 1_000;
    const { run, duplicate } = await h.service.receiveWebhook(token, new Headers({ "x-pdmux-delivery": delivery }), JSON.stringify({ delivery }), async () => h.server.workflows);
    await h.drain();
    return { id: run.id, duplicate };
  };
}
async function tick(h: DrainFixture, workflowId: string): Promise<void> {
  h.clock.now += 60 * MINUTE;
  await h.engine.start({ workflowId, scheduled: true });
  await h.drain();
}
const statuses = async (h: DrainFixture, ids: string[]): Promise<string[]> => Promise.all(ids.map(async (id) => (await h.run(id)).status));
const runsOf = (h: DrainFixture, workflowId: string): Promise<WorkflowRun[]> => h.db.getRepository(WorkflowRun).find({ where: { workflowId }, order: { createdAt: "ASC" } });
const unrecorded = (): void => undefined;
const on = async (h: DrainFixture): Promise<void> => { await h.serverDrain.turn(true, "Dana", unrecorded); await h.drain(); };
const off = async (h: DrainFixture): Promise<void> => { await h.serverDrain.turn(false, "Dana", unrecorded); await h.drain(); };

/** One command, then a clean-up command when it fails. */
const tidied = (name: string, command: string): Json => {
  const base = running(name, command) as { nodes: Json[]; edges: Json[] };
  const at = { x: 0, y: 0 };
  return {
    ...base,
    nodes: [...base.nodes, { id: "second", type: "host.exec", position: at, config: { hostId: HOST, command: "second" } }, { id: "tidy", type: "cleanup.start", position: at, config: {} }, { id: "undo", type: "host.exec", position: at, config: { hostId: HOST, command: "undo" } }],
    edges: [...base.edges, { id: "e1", from: "cmd", to: "second", when: "success" }, { id: "e2", from: "tidy", to: "undo", when: "success" }],
  };
};

describe("[TC-PDAUTO-524] a drained server starts no run and ends those it has", () => {
  it("[TC-PDAUTO-524] a new run waits in the queue with the reason, and one under way goes through its next step and its clean-up", async () => {
    const h = await drainFixture();
    const old = await go(h, await make(h, tidied("Deploy", "first")));
    const plain = await make(h, running("Plain", "echo"));
    await on(h);
    const late = await go(h, plain);
    expect(await h.run(late)).toMatchObject({ status: "queued", startedAt: null });
    for (const reason of [(await h.service.getRun(ORG, late)).queueReason, (await h.service.listRuns(ORG, {})).find((run) => run.id === late)?.queueReason]) expect(reason).toEqual({ code: "DRAINING" });

    await h.answer("first");
    expect(h.execs.map((exec) => exec.command)).toEqual(["second"]);
    await h.answer("second", { exitCode: 1 });
    expect(await h.run(old)).toMatchObject({ status: "failed", cleanupStatus: "running" });
    expect(await h.serverDrain.view()).toMatchObject({ state: "draining", running: 0, cleanups: 1, queued: 1 });
    await h.answer("undo");
    expect(await h.run(old)).toMatchObject({ status: "failed", cleanupStatus: "succeeded" });

    // Neither the place that came free nor the minute's sweep starts it.
    await h.pass(5 * MINUTE);
    const revision = (await h.run(late)).revision;
    await h.engine.sweep();
    await h.drain();
    expect(await h.run(late)).toMatchObject({ status: "queued", revision });
    expect(h.execs).toEqual([]);

    await off(h);
    expect((await h.run(late)).status).toBe("running");
    expect((await h.service.getRun(ORG, late)).queueReason).toBeUndefined();
  });

  it("[TC-PDAUTO-524] a start that read the switch before it was turned is held by the statement that starts it", async () => {
    // How many of the engine's next reads of the switch are from before it was turned.
    let before = 0;
    const h: DrainFixture = await drainFixture({ drain: { read: async () => (before-- > 0 ? { on: false, at: null, by: null } : h.turn.read()) } });
    const work = await make(h, running("Work", "echo"));
    const failed = await go(h, work);
    await h.answer("echo", { exitCode: 1 });
    // It waits for its lock group no minute: taken for a group that is busy, it would be cancelled.
    const grouped = await make(h, holding("Release", { concurrency: { group: "release", mode: "exclusive", waitMinutes: 0 } }));
    await h.turn.turn(true, "Dana");
    const ids: string[] = [];
    for (const workflowId of [work, grouped]) {
      ids.push((await h.service.runManual(ORG, workflowId, OWNER, {})).id);
      before = 1;
      await h.drain();
    }
    expect(await statuses(h, ids)).toEqual(["queued", "queued"]);
    expect(await h.run(ids[1]!)).toMatchObject({ lockWaiting: false });
    before = 1;
    expect(await refusalOf(h.service.retryStep(ORG, failed, (await h.steps(failed)).get("cmd")!.id, OWNER, (await h.run(failed)).revision))).toMatchObject({ code: "SERVER_DRAINING" });
    expect((await h.run(failed)).status).toBe("failed");
    before = 0;
    await off(h);
    expect(await statuses(h, ids)).toEqual(["running", "running"]);
  });

  it("[TC-PDAUTO-524] a waiting run is not judged meanwhile: its owner's access is read when it starts", async () => {
    let access = false;
    const h = await drainFixture({ authority: { ceilingFor: async () => (access ? "admin" : null) } });
    const plain = await make(h, holding("Plain"));
    await on(h);
    const id = await go(h, plain);
    expect((await h.run(id)).status).toBe("queued");
    access = true;
    await off(h);
    expect((await h.run(id)).status).toBe("running");
  });

  it("[TC-PDAUTO-524] a run that needs a person goes on when its step is tried again; a failed one is not opened, and its continue waits", async () => {
    const h = await drainFixture();
    const work = await make(h, running("Work", "echo"));
    const [stuck, failed] = [await go(h, work), await go(h, work)];
    await h.answer("echo", { exitCode: 1 });
    expect((await h.run(failed)).status).toBe("failed");
    // Its command never answers, and its time is up: nobody knows whether it did its work.
    await h.pass((await h.steps(stuck)).get("cmd")!.deadlineAt!.getTime() - h.clock.now + 1);
    expect((await h.run(stuck)).status).toBe("needs-attention");
    await on(h);

    const retry = async (id: string): Promise<unknown> => h.service.retryStep(ORG, id, (await h.steps(id)).get("cmd")!.id, OWNER, (await h.run(id)).revision);
    expect(await refusalOf(retry(failed))).toMatchObject({ code: "SERVER_DRAINING", status: 409 });
    // Refused before it takes the sessions it held (this harness has none to give) for a start that is refused anyway.
    const cmd = (await h.steps(failed)).get("cmd")!;
    await h.db.getRepository(WorkflowStep).insert({ ...cmd, id: crypto.randomUUID(), nodeId: "pick", nodeType: "session.pick", status: "succeeded", code: null, message: null, dispatchId: null, output: { hostId: HOST, sessionKey: "work", sessionName: "work", backend: "tmux", leaseId: "lease-1" } } as never);
    expect(await refusalOf(retry(failed))).toMatchObject({ code: "SERVER_DRAINING" });
    await h.db.getRepository(WorkflowStep).delete({ runId: failed, nodeId: "pick" });
    expect((await h.run(failed)).status).toBe("failed");
    await retry(stuck);
    await h.drain();
    expect((await h.run(stuck)).status).toBe("running");
    expect(h.execs).toHaveLength(2);

    const next = await h.service.continueRun(ORG, failed, OWNER, { nodeId: "cmd", confirm: true });
    await h.drain();
    expect((await h.run(next.id)).status).toBe("queued");
    await off(h);
    expect((await h.run(next.id)).status).toBe("running");
  });

  it("[TC-PDAUTO-524] a run in a lock group's line leaves it, does not run out of time meanwhile, and gets its place back", async () => {
    const h = await drainFixture();
    const group = { concurrency: { group: "release", mode: "exclusive", waitMinutes: 30 } };
    const held = await go(h, await make(h, holding("First", group)));
    const second = await go(h, await make(h, holding("Second", group)));
    const third = await go(h, await make(h, holding("Third", group)));
    expect(await h.run(second)).toMatchObject({ status: "queued", lockWaiting: true });
    const place = (await h.run(second)).lockWaitSince;
    await on(h);
    expect(await h.run(second)).toMatchObject({ lockWaiting: false, lockWaitSince: place });
    const refused = await h.service.startNow(ORG, second, OWNER, (await h.run(second)).revision).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: "SERVER_DRAINING" });
    // It has no step to continue from, and needs nothing done: it starts by itself.
    expect((refused as AppException).message).toContain("This run stays in the queue and starts by itself");
    expect((refused as AppException).message).not.toContain("continue the run");
    for (let hour = 0; hour < 3; hour++) {
      await h.pass(60 * MINUTE);
      await h.engine.sweep();
    }
    await h.drain();
    expect(await statuses(h, [held, second, third])).toEqual(["running", "queued", "queued"]);
    // One that got in line in the moment the drain was turned on does not run out of time there either.
    await h.db.getRepository(WorkflowRun).update({ id: third }, { lockWaiting: true, lockLineSince: new Date(h.clock.now - 60 * MINUTE) });
    await h.engine.sweep();
    expect(await h.run(third)).toMatchObject({ status: "queued", lockWaiting: false });
    await off(h);
    expect(await h.run(second)).toMatchObject({ status: "queued", lockWaiting: true, lockWaitSince: place });
    await h.choose(held, "ok");
    expect(await statuses(h, [held, second, third])).toEqual(["succeeded", "running", "queued"]);
  });
});

describe("[TC-PDAUTO-525] nothing that came during a drain is lost", () => {
  it("[TC-PDAUTO-525] webhooks and ticks start in their order after the drain, also when the server restarted meanwhile, and no workflow's switch moved", async () => {
    const h = await drainFixture();
    const hooked = await make(h, holding("Hooked", UNATTENDED, HOOK));
    const hourly = await make(h, holding("Hourly", {}, HOURLY));
    const before = await h.db.getRepository(Workflow).find({ order: { id: "ASC" } });
    const deliver = await hook(h, hooked);
    const switches = (rows: Workflow[]): unknown[] => rows.map((row) => [row.id, row.enabled, row.enabledAt?.getTime(), row.pausedAt]);
    await on(h);
    const first = await deliver("a");
    await tick(h, hourly);
    const second = await deliver("b");
    expect(await deliver("a")).toEqual({ id: first.id, duplicate: true });
    await tick(h, hourly);
    const ticks = (await runsOf(h, hourly)).map((run) => run.id);
    expect(ticks).toHaveLength(2);
    const order = [first.id, ticks[0]!, second.id, ticks[1]!];
    expect(await statuses(h, order)).toEqual(["queued", "queued", "queued", "queued"]);

    // Another process over the same rows: the switch is on there too. Its queue has lost every job there was.
    h.jobs.splice(0);
    const started: string[] = [];
    const deps = (h.engine as unknown as { deps: ConstructorParameters<typeof WorkflowEngine>[0] }).deps;
    const restarted = new WorkflowEngine({ ...deps, drain: new DrainSwitch(h.db.manager, () => h.clock.now), audit: (entry) => { if (entry.action === "workflow.run.start") started.push(String(entry.metadata?.runId)); } });
    h.clock.now += 10 * MINUTE;
    await restarted.sweep();
    expect(h.jobs.filter((job) => job.name === "pdmux.flow.start")).toEqual([]);
    expect(await statuses(h, order)).toEqual(["queued", "queued", "queued", "queued"]);

    await h.turn.turn(false, "Dana");
    await restarted.drainTurned(false);
    for (let job = h.jobs.shift(); job; job = h.jobs.shift()) if (job.name === "pdmux.flow.start") await restarted.start(job.payload);
    expect(started).toEqual(order);
    expect(switches(await h.db.getRepository(Workflow).find({ order: { id: "ASC" } }))).toEqual(switches(before));
  });

  it("[TC-PDAUTO-525] deliveries of a workflow that does not wait for its lock group run one after the other instead of being cancelled", async () => {
    const h = await drainFixture();
    const release = await make(h, holding("Release", { ...UNATTENDED, concurrency: { group: "release", mode: "exclusive", waitMinutes: 0 } }, HOOK));
    const deliver = await hook(h, release);
    await on(h);
    const ids = [(await deliver("a")).id, (await deliver("b")).id];
    await off(h);
    await h.engine.sweep();
    expect(await statuses(h, ids)).toEqual(["running", "queued"]);
    // The run's page says the same: it waits a day, not until the minute it got in line.
    const { group } = await h.service.getRun(ORG, ids[1]!);
    expect(Date.parse(group!.expiresAt!) - Date.parse(group!.since!)).toBe(24 * 60 * MINUTE);
    await h.choose(ids[0]!, "ok");
    expect(await statuses(h, ids)).toEqual(["succeeded", "running"]);
    // One that comes after the drain is the workflow's own to refuse again.
    const late = await deliver("c");
    expect(await h.run(late.id)).toMatchObject({ status: "cancelled", code: "GROUP_BUSY" });
  });

  it("[TC-PDAUTO-525] a schedule with a run limit keeps one tick waiting, as it does without a drain", async () => {
    const h = await drainFixture();
    const one = await make(h, holding("One at a time", { concurrency: { maxRuns: 1 } }, HOURLY));
    await on(h);
    for (let hour = 0; hour < 3; hour++) await tick(h, one);
    expect((await runsOf(h, one)).map((run) => run.status)).toEqual(["queued"]);
    await off(h);
    expect((await runsOf(h, one)).map((run) => run.status)).toEqual(["running"]);
  });

  it("[TC-PDAUTO-525] a run of a workflow that is switched off stays held when the drain ends", async () => {
    const h = await drainFixture();
    const hooked = await make(h, holding("Hooked", UNATTENDED, HOOK));
    const deliver = await hook(h, hooked);
    await on(h);
    const { id } = await deliver("a");
    h.clock.now += 1_000;
    await h.service.setEnabled(ORG, hooked, OWNER, false);
    await off(h);
    expect((await h.run(id)).status).toBe("queued");
    await h.service.setEnabled(ORG, hooked, OWNER, true);
    await h.pass(2 * MINUTE);
    await h.engine.sweep();
    await h.drain();
    expect((await h.run(id)).status).toBe("running");
  });
});

describe("[TC-PDAUTO-526] ready, and who still waits", () => {
  it("[TC-PDAUTO-526] it is ready once no run and no clean-up is under way; runs that wait for a person are counted apart", async () => {
    const h = await drainFixture();
    expect(await h.serverDrain.view()).toEqual({ state: "off", since: null, by: null, running: 0, cleanups: 0, waitingForPerson: 0, queued: 0, standing: 0, workflowsOff: false });
    const work = await go(h, await make(h, running("Work", "echo")));
    const asked = await go(h, await make(h, holding("Asked")));
    const paused = await go(h, await make(h, running("Paused", "slow")));
    await h.service.pauseRun(ORG, paused, OWNER, (await h.run(paused)).revision);
    const pending = await make(h, holding("Pending", {}, HOOK));
    const { id: waits } = await (await hook(h, pending))("a");
    expect((await h.run(waits)).status).toBe("pending");
    await on(h);
    const since = new Date(h.clock.now).toISOString();
    // The paused run's command still runs on its host: an agent restarted now would end it.
    expect(await h.serverDrain.view()).toMatchObject({ state: "draining", since, by: "Dana", running: 2, cleanups: 0, waitingForPerson: 2, queued: 0 });
    await h.answer("slow");
    expect((await h.run(paused)).status).toBe("paused");
    expect(await h.serverDrain.view()).toMatchObject({ state: "draining", running: 1, waitingForPerson: 3 });
    await h.answer("echo");
    expect((await h.run(work)).status).toBe("succeeded");
    expect(await h.serverDrain.view()).toMatchObject({ state: "ready", running: 0, cleanups: 0, waitingForPerson: 3 });

    // The start approval granted now only puts the run in the queue; the approval inside a run lets that run go on.
    await h.choose(waits, "approve");
    expect((await h.run(waits)).status).toBe("queued");
    await h.choose(asked, "ok");
    expect((await h.run(asked)).status).toBe("succeeded");
    expect(await h.serverDrain.view()).toMatchObject({ state: "ready", waitingForPerson: 1, queued: 1 });
  });

  it("[TC-PDAUTO-526] a run with an approval open and a command beside it is under way", async () => {
    const h = await drainFixture();
    const base = holding("Both") as { nodes: Json[]; edges: Json[] };
    const both = { ...base, nodes: [...base.nodes, { id: "cmd", type: "host.exec", position: { x: 0, y: 0 }, config: { hostId: HOST, command: "beside" } }], edges: [...base.edges, { id: "e1", from: "start", to: "cmd", when: "success" }] };
    await go(h, await make(h, both));
    await on(h);
    expect(await h.serverDrain.view()).toMatchObject({ state: "draining", running: 1, waitingForPerson: 0 });
    await h.answer("beside");
    expect(await h.serverDrain.view()).toMatchObject({ state: "ready", running: 0, waitingForPerson: 1 });
  });

  it("[TC-PDAUTO-526] a command a run that needs a person left behind counts until its time limit, not for ever", async () => {
    const h = await drainFixture();
    const id = await go(h, await make(h, running("Work", "echo")));
    await h.db.getRepository(WorkflowRun).update({ id }, { status: "needs-attention" });
    await on(h);
    expect(await h.serverDrain.view()).toMatchObject({ state: "draining", running: 1 });
    h.clock.now = (await h.steps(id)).get("cmd")!.deadlineAt!.getTime() + 1;
    expect(await h.serverDrain.view()).toMatchObject({ state: "ready", waitingForPerson: 1 });
  });

  it.each(["agent.run", "host.exec"])("[TC-PDAUTO-526] a job of an ended run that is still being stopped counts as clean-up: %s", async (nodeType) => {
    const h = await drainFixture();
    const id = await go(h, await make(h, running("Work", "echo")));
    await h.answer("echo");
    await h.db.getRepository(WorkflowStep).update({ runId: id, nodeId: "cmd" }, { nodeType, status: "waiting", wakeKind: "job", dispatchId: crypto.randomUUID() });
    await on(h);
    expect(await h.serverDrain.view()).toMatchObject({ state: "draining", running: 0, cleanups: 1 });
  });

  it("[TC-PDAUTO-526] it says when what is under way stands still: automation paused in its organization, workflows switched off", async () => {
    const h = await drainFixture();
    await go(h, await make(h, running("Work", "echo")));
    await on(h);
    expect(await h.serverDrain.view()).toMatchObject({ state: "draining", standing: 0, workflowsOff: false });
    h.server.paused.add(ORG);
    h.server.workflows = false;
    expect(await h.serverDrain.view()).toMatchObject({ state: "draining", running: 1, standing: 1, workflowsOff: true });
    // With workflows off as well, that is what a queued run says first: ending the drain alone would not start it.
    h.server.workflows = true;
    const late = await go(h, await make(h, running("Late", "late")));
    h.server.workflows = false;
    expect((await h.service.getRun(ORG, late)).queueReason).toEqual({ code: "WORKFLOWS_OFF" });
  });
});

describe("[TC-PDAUTO-527] the switch", () => {
  it("[TC-PDAUTO-527] it is the same after a restart, and turning it the way it is changes neither who turned it nor when", async () => {
    const h = await drainFixture();
    expect(await h.turn.turn(false, "Nobody")).toBe(false);
    expect((await h.serverDrain.turn(true, "Dana", unrecorded)).changed).toBe(true);
    const at = new Date(h.clock.now).toISOString();
    h.clock.now += MINUTE;
    expect(await h.serverDrain.turn(true, "Kim", unrecorded)).toMatchObject({ changed: false, drain: { state: "ready", since: at, by: "Dana" } });
    expect(await new DrainSwitch(h.db.manager).read()).toEqual({ on: true, at: new Date(at), by: "Dana" });
    expect((await h.serverDrain.turn(false, "Kim", unrecorded)).drain).toMatchObject({ state: "off", since: null, by: null });
    expect(await h.engine.drainEnd()).toEqual(new Date(h.clock.now));
  });
});

/** `count` runs of `workflowId` that wait, each of an owner of its own, `together` of them made in the same moment. In the order they start. */
async function waiting(h: DrainFixture, workflowId: string, count: number, together = 1): Promise<string[]> {
  const first = await h.run(await go(h, workflowId));
  const rows = Array.from({ length: count }, (_, index) => ({ ...first, id: randomUUID(), ownerId: `owner-${index}`, createdAt: new Date(first.createdAt.getTime() + 1_000 + Math.floor(index / together)) }));
  const runs = h.db.getRepository(WorkflowRun);
  for (let at = 0; at < rows.length; at += 50) await runs.insert(rows.slice(at, at + 50) as Parameters<typeof runs.insert>[0]);
  return [first, ...rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))].map((run) => run.id);
}
/** Grows by one for each run that is woken. */
const revisions = async (h: DrainFixture): Promise<number> => Number(await h.db.getRepository(WorkflowRun).sum("revision"));
const startedIn = (h: DrainFixture): unknown[] => h.audits.filter((entry) => entry.action === "workflow.run.start").map((entry) => entry.metadata?.runId);

describe("[TC-PDAUTO-579] the end of a drain with many runs waiting", () => {
  it("[TC-PDAUTO-579] asks for their starts with one job, and they start in the order they were made", async () => {
    const h = await drainFixture();
    const id = await make(h, holding("Many"));
    await on(h);
    const order = await waiting(h, id, 250, 3);
    const before = await revisions(h);
    h.jobs.splice(0);
    await h.serverDrain.turn(false, "Dana", unrecorded);
    // Nothing that grows with the runs is in the request.
    expect([h.jobs.length, await revisions(h)]).toEqual([1, before]);
    await h.drain();
    expect(startedIn(h)).toEqual(order);
  });

  it("[TC-PDAUTO-579] a server that stops in the middle loses none: the sweeps go on where it was, oldest first", async () => {
    const h = await drainFixture();
    const id = await make(h, holding("Many"));
    await on(h);
    const order = await waiting(h, id, 250);
    await h.serverDrain.turn(false, "Dana", unrecorded);
    await h.engine.start(h.jobs.shift()!.payload);
    // It ends after 30 starts, and its queue with it.
    for (const job of h.jobs.splice(0).slice(0, 30)) await h.engine.start(job.payload);
    h.jobs.splice(0);
    expect(startedIn(h)).toEqual(order.slice(0, 30));
    for (let sweeps = 0; sweeps < 3; sweeps++) {
      h.clock.now += 10 * MINUTE;
      await h.engine.sweep();
      await h.drain();
    }
    expect(startedIn(h)).toEqual(order);
  });

  it("[TC-PDAUTO-579] turned on again in the middle, it wakes no more, and the next end of it wakes them all", async () => {
    const h = await drainFixture();
    const id = await make(h, holding("Many"));
    await on(h);
    const order = await waiting(h, id, 250);
    const before = await revisions(h);
    await h.serverDrain.turn(false, "Dana", unrecorded);
    await h.engine.start(h.jobs.shift()!.payload);
    const woken = (await revisions(h)) - before;
    await on(h);
    expect([woken < order.length, (await revisions(h)) - before, startedIn(h)]).toEqual([true, woken, []]);
    await off(h);
    expect(startedIn(h)).toEqual(order);
  });

  it("[TC-PDAUTO-579] a run that reads the switch just before it is turned keeps its place in its group's line", async () => {
    const h = await drainFixture();
    const group = { concurrency: { group: "release", mode: "exclusive", waitMinutes: 30 } };
    const held = await go(h, await make(h, holding("First", group)));
    const second = await go(h, await make(h, holding("Second", group)));
    const third = await go(h, await make(h, holding("Third", group)));
    const place = (await h.run(second)).lockWaitSince;
    await on(h);
    h.clock.now += MINUTE;
    spyOn(h.turn, "read").mockResolvedValueOnce(NEVER_DRAINED);
    await h.engine.start({ runId: second });
    expect(await h.run(second)).toMatchObject({ status: "queued", lockWaiting: false, lockLineSince: null, lockWaitSince: place });
    await off(h);
    await h.choose(held, "ok");
    expect(await statuses(h, [held, second, third])).toEqual(["succeeded", "running", "queued"]);
  });
});
