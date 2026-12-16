import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { NOTICE_COPY } from "../notifications/notice-copy";
import { closeEngines, dropSchema, engineFixture, holding, HOST, ORG, OWNER, refusalOf, running, type EngineFixture } from "./run-places.fixture";
import { FLOW_START_JOB } from "./workflow-engine";
import { Workflow, WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

setDefaultTimeout(20_000);
afterEach(closeEngines);
afterAll(dropSchema);

const MINUTE = 60_000;
const SCHEDULE = { type: "trigger.schedule", config: { cron: "*/5 * * * *" } };
const FAILED = { pauseOn: ["failed"] };
const ONE = { concurrency: { maxRuns: 1 } };
const at = { x: 0, y: 0 };

async function made(h: EngineFixture, definition: unknown): Promise<string> {
  return (await h.service.create(ORG, OWNER, definition)).id;
}

/** Starts a run by hand, as the page does: also in a workflow that is off. The clock moves, as it does for a person. */
async function go(h: EngineFixture, workflowId: string, options: { dryRun?: boolean } = {}): Promise<string> {
  h.clock.now += 1_000;
  const run = await h.service.runManual(ORG, workflowId, OWNER, {}, { allowDisabled: true, ...options });
  await h.drain();
  return run.id;
}

/** The schedule's tick, in the next minute. */
async function tick(h: EngineFixture, workflowId: string): Promise<WorkflowRun[]> {
  h.clock.now += MINUTE;
  const before = await h.db.getRepository(WorkflowRun).find({ where: { workflowId }, select: { id: true } });
  await h.engine.start({ workflowId, scheduled: true });
  await h.drain();
  return (await h.db.getRepository(WorkflowRun).find({ where: { workflowId } })).filter((run) => !before.some((known) => known.id === run.id));
}

async function row(h: EngineFixture, workflowId: string): Promise<Pick<Workflow, "enabled" | "pausedAt" | "pauseReason" | "pausedByRunId">> {
  const { enabled, pausedAt, pauseReason, pausedByRunId } = await h.db.getRepository(Workflow).findOneOrFail({ where: { id: workflowId } });
  return { enabled, pausedAt, pauseReason, pausedByRunId };
}

async function status(h: EngineFixture, ...ids: string[]): Promise<string[]> {
  return Promise.all(ids.map(async (id) => (await h.run(id)).status));
}

/** A command that fails its run, then a clean-up of one command. */
function withCleanup(name: string, command: string, extra: Record<string, unknown>, trigger?: Record<string, unknown>): Record<string, unknown> {
  const base = running(name, command, extra, trigger) as { nodes: unknown[]; edges: unknown[] };
  return {
    ...base,
    nodes: [...base.nodes, { id: "tidy", type: "cleanup.start", position: at, config: {} }, { id: "undo", type: "host.exec", position: at, config: { hostId: HOST, command: "undo" } }],
    edges: [...base.edges, { id: "c0", from: "tidy", to: "undo", when: "success" }],
  };
}

/** A workflow that asks, then hands the run over with `message`. */
function handing(name: string, message: string, extra: Record<string, unknown>): Record<string, unknown> {
  const base = holding(name, extra) as { nodes: unknown[]; edges: unknown[] };
  return {
    ...base,
    nodes: [...base.nodes, { id: "hand", type: "handoff", position: at, config: { message } }],
    edges: [...base.edges, { id: "h0", from: "ask", to: "hand", when: "ok" }],
  };
}

describe("a workflow that pauses itself", () => {
  it("[TC-PDFLOW-938] a failed run switches its workflow off, and the next tick makes no run", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", FAILED, SCHEDULE));
    expect([...h.schedules.keys()]).toEqual([`${FLOW_START_JOB}:${id}`]);
    const [run] = await tick(h, id);
    await h.answer("ship", { exitCode: 1 });
    expect(await status(h, run!.id)).toEqual(["failed"]);
    expect(await row(h, id)).toMatchObject({ enabled: false, pausedAt: new Date(h.clock.now), pausedByRunId: run!.id });
    expect([...h.schedules.keys()]).toEqual([]);
    // Also a tick that was on its way.
    expect(await tick(h, id)).toEqual([]);
    expect((await h.service.get(ORG, id)).paused).toEqual({ at: new Date(h.clock.now - MINUTE).toISOString(), runId: run!.id, reason: expect.stringMatching(/^cmd: /) });
  });

  it("[TC-PDFLOW-939] no tick starts a run while the failed run cleans up", async () => {
    const h = await engineFixture();
    const id = await made(h, withCleanup("Deploy", "ship", FAILED, SCHEDULE));
    const [run] = await tick(h, id);
    await h.answer("ship", { exitCode: 1 });
    expect(await h.run(run!.id)).toMatchObject({ status: "failed", cleanupStatus: "running" });
    expect(await tick(h, id)).toEqual([]);
    await h.answer("undo");
    expect(await h.run(run!.id)).toMatchObject({ cleanupStatus: "succeeded" });
    expect(await tick(h, id)).toEqual([]);
  });

  it("[TC-PDFLOW-940] [TC-PDFLOW-950] the runs that waited do not start, and go on when a person switches it on again", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", { ...FAILED, ...ONE }));
    const first = await go(h, id);
    const waiting = [await go(h, id), await go(h, id)];
    await h.answer("ship", { exitCode: 1 });
    await h.engine.sweep();
    await h.pass(10 * MINUTE);
    await h.engine.sweep();
    await h.drain();
    expect(await status(h, first, ...waiting)).toEqual(["failed", "queued", "queued"]);
    expect(h.execs).toEqual([]);
    expect(await h.service.get(ORG, id)).toMatchObject({ enabled: false, paused: { runId: first }, heldRuns: 2 });
    // [TC-PDWEB-475] Each says so itself; the run that ended does not.
    expect((await Promise.all([first, ...waiting].map((run) => h.service.getRun(ORG, run)))).map((run) => run.held)).toEqual([false, true, true]);

    const on = await h.service.setEnabled(ORG, id, OWNER, true);
    expect(on).toMatchObject({ enabled: true, paused: null, heldRuns: 0 });
    expect(await row(h, id)).toEqual({ enabled: true, pausedAt: null, pauseReason: null, pausedByRunId: null });
    // Woken by the switch itself, not by a sweep.
    await h.drain();
    expect(await status(h, ...waiting)).toEqual(["running", "queued"]);
    await h.answer("ship");
    expect(await status(h, ...waiting)).toEqual(["succeeded", "running"]);
  });

  it("[TC-PDFLOW-944] a hand-over gives its own words as the reason", async () => {
    const h = await engineFixture();
    const id = await made(h, handing("Deploy", "The release is **half** out", { pauseOn: ["handed-over"] }));
    const run = await go(h, id);
    await h.choose(run, "ok");
    expect(await status(h, run)).toEqual(["handed-over"]);
    expect((await h.service.get(ORG, id)).paused).toEqual({ at: new Date(h.clock.now).toISOString(), runId: run, reason: "The release is **half** out" });
  });

  it("[TC-PDFLOW-945] a failure gives the step's name and what it said; a cancel says who, and a success says nothing", async () => {
    const h = await engineFixture();
    const named = running("Deploy", "ship", { pauseOn: ["failed", "cancelled", "succeeded"] }) as { nodes: Array<Record<string, unknown>> };
    named.nodes[1]!.name = "Ship it";
    const id = await made(h, named);
    const failed = await go(h, id);
    await h.answer("ship", { exitCode: 3 });
    const said = (await h.run(failed)).message;
    expect(said).toMatch(/^cmd: .+/);
    expect((await row(h, id)).pauseReason).toBe(`Ship it: ${said!.slice("cmd: ".length)}`);

    await h.service.setEnabled(ORG, id, OWNER, true);
    const cancelled = await go(h, id);
    await h.service.cancelRun(ORG, cancelled, OWNER);
    expect(await row(h, id)).toMatchObject({ enabled: false, pausedByRunId: cancelled, pauseReason: "Cancelled by Owner" });

    await h.service.setEnabled(ORG, id, OWNER, true);
    h.execs.length = 0;
    const done = await go(h, id);
    await h.answer("ship");
    expect((await h.service.get(ORG, id)).paused).toMatchObject({ runId: done, reason: null });
  });

  it("[TC-PDFLOW-946] the reason keeps 500 characters and no half of one, whatever the run carried", async () => {
    const h = await engineFixture();
    // The cut falls on the emoji: 499 letters, then it, then more.
    const id = await made(h, handing("Deploy", `${"a".repeat(499)}🚢${"b".repeat(40)}`, { pauseOn: ["handed-over"] }));
    await h.choose(await go(h, id), "ok");
    const reason = (await row(h, id)).pauseReason!;
    expect([...reason]).toHaveLength(500);
    expect(reason.endsWith("a🚢")).toBe(true);

    // A host's output can hold what PostgreSQL refuses, a NUL and half a character: the end of the run must not fail over it.
    const other = await made(h, running("Other", "ship", FAILED));
    const run = await go(h, other);
    await h.answer("ship", { exitCode: undefined, code: "EXEC_FAILED", message: "no\u0000 \ud83d go" });
    expect(await status(h, run)).toEqual(["failed"]);
    expect((await row(h, other)).pauseReason).toBe("cmd: no \ufffd go");
  });

  it("[TC-PDFLOW-948] [TC-PDFLOW-959] the reason is in no template, prompt, audit row or notice; the audit names the run, how it ended and its code", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", { ...FAILED, ...ONE }));
    const run = await go(h, id);
    const next = await go(h, id);
    await h.answer("ship", { exitCode: undefined, code: "EXEC_FAILED", message: "CANARY-REASON" });
    expect((await row(h, id)).pauseReason).toBe("cmd: CANARY-REASON");
    expect(h.audits.filter((entry) => entry.action === "workflow.pause")).toEqual([
      { action: "workflow.pause", actorId: "owner", actorName: "Owner", targetType: "workflow", targetId: id, metadata: { runId: run, status: "failed", code: "EXEC_FAILED" } },
    ]);
    // The run after it reads nothing of it either: what a template can name is the run's own.
    await h.service.setEnabled(ORG, id, OWNER, true);
    await h.drain();
    await h.answer("ship");
    expect(await status(h, next)).toEqual(["succeeded"]);
    expect(JSON.stringify([h.audits, h.notices])).not.toContain("CANARY-REASON");
    expect(JSON.stringify([await h.run(next), ...(await h.steps(next)).values()])).not.toContain("CANARY-REASON");
  });

  it("[TC-PDFLOW-949] only its owner and an administrator switch it on again", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", FAILED));
    await go(h, id);
    await h.answer("ship", { exitCode: 1 });
    const colleague: WorkflowActor = { id: "other", name: "Other", canManage: false, person: true };
    expect(await refusalOf(h.service.setEnabled(ORG, id, colleague, true))).toMatchObject({ code: "WORKFLOW_FORBIDDEN", status: 403 });
    expect((await row(h, id)).enabled).toBe(false);
    expect((await h.service.setEnabled(ORG, id, { ...colleague, canManage: true }, true)).enabled).toBe(true);
  });

  it("[TC-PDFLOW-951] [TC-PDFLOW-955] a dry run, a workflow without pauseOn and an end it does not name leave it on", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", FAILED));
    const dry = await go(h, id, { dryRun: true });
    await h.answer("ship", { exitCode: 1 });
    expect(await h.run(dry)).toMatchObject({ status: "failed", dryRun: true });
    expect((await row(h, id)).enabled).toBe(true);
    await go(h, id);
    await h.answer("ship");
    expect((await row(h, id)).enabled).toBe(true);

    const plain = await made(h, running("Plain", "ship"));
    await go(h, plain);
    await h.answer("ship", { exitCode: 1 });
    expect(await h.service.get(ORG, plain)).toMatchObject({ enabled: true, paused: null });
    expect(h.audits.some((entry) => entry.action === "workflow.pause")).toBe(false);
  });

  it("[TC-PDFLOW-952] a run started by hand that fails while it is off changes neither the reason nor the time", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", FAILED));
    await go(h, id);
    await h.answer("ship", { exitCode: 1 });
    const before = await row(h, id);
    const again = await go(h, id);
    await h.answer("ship", { exitCode: 2 });
    expect(await status(h, again)).toEqual(["failed"]);
    expect(await row(h, id)).toEqual(before);
    expect(h.audits.filter((entry) => entry.action === "workflow.pause")).toHaveLength(1);
    // Neither does a person who switches off what is off.
    h.clock.now += MINUTE;
    await h.service.setEnabled(ORG, id, OWNER, false);
    expect(await row(h, id)).toEqual(before);
  });

  it("[TC-PDFLOW-953] the end of a run that never started leaves it on: refused, cancelled while it waited, out of time in line", async () => {
    const h = await engineFixture();
    const ends = { pauseOn: ["failed", "cancelled"] };
    const asks = await made(h, running("Asks", "ship", { ...ends, requireStartApproval: true }));
    const refused = await go(h, asks);
    expect(await status(h, refused)).toEqual(["pending"]);
    await h.choose(refused, "reject");
    expect(await h.run(refused)).toMatchObject({ status: "cancelled", code: "START_REJECTED" });

    const one = await made(h, holding("One", { ...ends, ...ONE }));
    const held = await go(h, one);
    const waited = await go(h, one);
    await h.service.cancelRun(ORG, waited, OWNER);
    expect(await status(h, held, waited)).toEqual(["running", "cancelled"]);

    const holder = await go(h, await made(h, holding("Holder", { concurrency: { group: "release", mode: "exclusive" } })));
    const lined = await made(h, holding("Lined", { ...ends, concurrency: { group: "release", mode: "shared", waitMinutes: 10 } }));
    const late = await go(h, lined);
    h.clock.now += 11 * MINUTE;
    await h.engine.sweep();
    await h.drain();
    expect(await status(h, holder)).toEqual(["running"]);
    expect(await h.run(late)).toMatchObject({ status: "cancelled", code: "GROUP_WAIT_EXPIRED" });
    for (const id of [asks, one, lined]) expect((await row(h, id)).enabled).toBe(true);
  });

  it("[TC-PDFLOW-957] a server that starts again keeps it off, with its reason and its waiting run", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", { ...FAILED, ...ONE }, SCHEDULE));
    const [run] = await tick(h, id);
    const waiting = await go(h, id);
    await h.answer("ship", { exitCode: 1 });
    const before = await row(h, id);
    // Another process on the same database: nothing in memory, and the queue's schedules put back.
    h.jobs.length = 0;
    h.schedules.clear();
    const next = await engineFixture(h.db);
    next.clock.now = h.clock.now + 10 * MINUTE;
    await next.engine.sweep();
    await next.drain();
    expect([...next.schedules.keys()]).toEqual([]);
    expect(await status(next, run!.id, waiting)).toEqual(["failed", "queued"]);
    expect(await row(next, id)).toEqual(before);
  });

  it("[TC-PDFLOW-958] trying the failed run again until it succeeds leaves the workflow off", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", FAILED));
    const run = await go(h, id);
    await h.answer("ship", { exitCode: 1 });
    const before = await row(h, id);
    const step = (await h.steps(run)).get("cmd")!;
    await h.service.retryStep(ORG, run, step.id, OWNER, (await h.run(run)).revision);
    await h.drain();
    await h.answer("ship");
    expect(await status(h, run)).toEqual(["succeeded"]);
    expect(await row(h, id)).toEqual(before);
  });

  it("[TC-PDFLOW-960] the end's notice says that the workflow was paused, also after a success that only looked", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", FAILED));
    const run = await go(h, id);
    await h.answer("ship", { exitCode: 1 });
    await Bun.sleep(5);
    const [ended] = h.notices.filter((notice) => notice.event === "workflow.run.failed");
    expect(ended).toMatchObject({ path: `/workflows/runs/${run}` });
    expect(ended!.message).toEndWith("The workflow was paused: no new run starts until a person turns it on. Its page says why.");
    expect(ended!.localized?.ko?.message).toEndWith(NOTICE_COPY.ko.workflow.run.paused);
    // A run by hand while it is off pauses nothing, and its notice does not say so.
    await go(h, id);
    await h.answer("ship", { exitCode: 1 });
    await Bun.sleep(5);
    const later = h.notices.filter((notice) => notice.event === "workflow.run.failed").at(-1)!;
    expect(later.message).not.toContain("paused");

    // Nothing but a trigger: a run that only checked, which is not announced otherwise.
    const quiet = { ...running("Look", "x", { pauseOn: ["succeeded"] }), nodes: [{ id: "start", type: "trigger.manual", position: at, config: {} }], edges: [] };
    const look = await go(h, await made(h, quiet));
    await Bun.sleep(5);
    expect(await status(h, look)).toEqual(["succeeded"]);
    expect(h.notices.filter((notice) => notice.event === "workflow.run.succeeded")).toEqual([expect.objectContaining({ path: `/workflows/runs/${look}`, message: expect.stringContaining("The workflow was paused") })]);
  });
});

describe("when a workflow that was off counts as switched on", () => {
  /** A run that fails, which switches the workflow off. */
  const failOnce = async (h: EngineFixture, id: string): Promise<void> => {
    await go(h, id);
    await h.answer("ship", { exitCode: 1 });
    expect((await row(h, id)).pausedByRunId).not.toBeNull();
    h.clock.now += MINUTE;
  };

  it("[TC-PDFLOW-961] switched on again after it paused itself, it keeps the time; after a person switched it off, it starts anew", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", FAILED));
    const on = (await h.service.get(ORG, id)).enabledAt;
    expect(on).toBe(new Date(h.clock.now).toISOString());
    await failOnce(h, id);
    expect((await h.service.get(ORG, id)).enabledAt).toBe(on);
    expect((await h.service.setEnabled(ORG, id, OWNER, true)).enabledAt).toBe(on);
    await h.service.setEnabled(ORG, id, OWNER, false);
    h.clock.now += MINUTE;
    expect((await h.service.setEnabled(ORG, id, OWNER, true)).enabledAt).toBe(new Date(h.clock.now).toISOString());
  });

  it("[TC-PDFLOW-961] one that was on without a kept time keeps its last change before the pause", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", FAILED));
    const workflows = h.db.getRepository(Workflow);
    const changed = new Date(h.clock.now);
    await workflows.update({ id }, { enabledAt: null, updatedAt: changed });
    await failOnce(h, id);
    expect((await workflows.findOneOrFail({ where: { id } })).updatedAt).not.toEqual(changed);
    expect((await h.service.setEnabled(ORG, id, OWNER, true)).enabledAt).toBe(changed.toISOString());
  });
});

describe("a workflow a person switched off", () => {
  it("[TC-PDFLOW-941] [TC-PDFLOW-942] a run that waited stays queued when the one before it ends, and goes on when the workflow is switched on", async () => {
    const h = await engineFixture();
    const id = await made(h, holding("Deploy", ONE, SCHEDULE));
    const first = await go(h, id);
    const byHand = await go(h, id);
    // A schedule skips at the limit; a webhook's or an event's run waits. This is one, as `createRun` records it.
    const workflow = await h.db.getRepository(Workflow).findOneOrFail({ where: { id } });
    const { run: triggered } = await h.engine.createRun({ workflow, trigger: "schedule", inputs: {}, triggerData: null, deliveryId: "schedule:x", startedBy: null });
    h.clock.now += 1_000;
    await h.service.setEnabled(ORG, id, OWNER, false);
    expect(await h.service.get(ORG, id)).toMatchObject({ enabled: false, paused: null, heldRuns: 2 });
    await h.choose(first, "ok");
    await h.engine.sweep();
    await h.pass(10 * MINUTE);
    expect(await status(h, first, byHand, triggered.id)).toEqual(["succeeded", "queued", "queued"]);

    await h.service.setEnabled(ORG, id, OWNER, true);
    await h.drain();
    expect(await status(h, byHand, triggered.id)).toEqual(["running", "queued"]);
    await h.choose(byHand, "ok");
    expect(await status(h, byHand, triggered.id)).toEqual(["succeeded", "running"]);
  });

  it("[TC-PDFLOW-943] a run started by hand while it is off starts, past the runs it holds; so does a continued one", async () => {
    const h = await engineFixture();
    const id = await made(h, running("Deploy", "ship", { ...FAILED, ...ONE }));
    const first = await go(h, id);
    const held = await go(h, id);
    await h.answer("ship", { exitCode: 1 });
    const byHand = await go(h, id);
    expect(await status(h, held, byHand)).toEqual(["queued", "running"]);
    await h.answer("ship");
    expect(await status(h, held, byHand)).toEqual(["queued", "succeeded"]);
    h.clock.now += 1_000;
    const continued = await h.service.continueRun(ORG, first, OWNER, { nodeId: "cmd" }, { allowDisabled: true });
    await h.drain();
    expect(await status(h, held, continued.id)).toEqual(["queued", "running"]);

    // Saved switched off, so no time is kept: the same.
    const imported = (await h.service.create(ORG, OWNER, holding("Imported"), { enabled: false })).id;
    expect(await status(h, await go(h, imported))).toEqual(["running"]);
  });

  it("[TC-PDFLOW-941] the runs it holds leave their lock group's line, and neither hold up others nor run out of time", async () => {
    const h = await engineFixture();
    const group = { concurrency: { group: "release", mode: "exclusive", waitMinutes: 60 } };
    const holder = await go(h, await made(h, holding("Holder", group)));
    const id = await made(h, holding("Deploy", group));
    const held = await go(h, id);
    const behind = await go(h, await made(h, holding("Other", group)));
    expect((await h.run(held)).lockWaiting).toBe(true);
    h.clock.now += 1_000;
    await h.service.setEnabled(ORG, id, OWNER, false);
    expect(await h.run(held)).toMatchObject({ status: "queued", lockWaiting: false, lockWaitSince: null, lockNoticeAt: null });
    await h.choose(holder, "ok");
    expect(await status(h, held, behind)).toEqual(["queued", "running"]);
    // It got in line in another process just then: the sweep takes it out, before its wait can run out.
    await h.db.getRepository(WorkflowRun).update({ id: held }, { lockWaiting: true, lockWaitSince: new Date(h.clock.now - 120 * MINUTE) });
    await h.engine.sweep();
    expect(await h.run(held)).toMatchObject({ status: "queued", lockWaiting: false, lockWaitSince: null });
    // Woken by hand all the same (a start job from before): it does not get back in line.
    await h.engine.start({ runId: held });
    expect(await h.run(held)).toMatchObject({ status: "queued", lockWaiting: false, lockWaitSince: null });
    await h.pass(90 * MINUTE);
    await h.engine.sweep();
    await h.drain();
    expect(await status(h, held, behind)).toEqual(["queued", "running"]);

    await h.service.setEnabled(ORG, id, OWNER, true);
    await h.drain();
    expect(await h.run(held)).toMatchObject({ status: "queued", lockWaiting: true, lockWaitSince: new Date(h.clock.now) });
    await h.engine.sweep();
    await h.choose(behind, "ok");
    expect(await status(h, held)).toEqual(["running"]);
  });

  it("[TC-PDFLOW-941] a start that was on its way when the workflow was switched off does not start", async () => {
    const h = await engineFixture();
    const id = await made(h, holding("Deploy", {}, SCHEDULE));
    const onItsWay = (await h.service.runManual(ORG, id, OWNER, {})).id;
    h.clock.now += 1_000;
    await h.service.setEnabled(ORG, id, OWNER, false);
    // A tick in another process that read the workflow just before: its run comes after the switch, and no person started it.
    h.clock.now += 1_000;
    const workflow = await h.db.getRepository(Workflow).findOneOrFail({ where: { id } });
    const { run: late } = await h.engine.createRun({ workflow, trigger: "schedule", inputs: {}, triggerData: null, deliveryId: "schedule:late", startedBy: null });
    expect(h.jobs.filter((job) => job.name === FLOW_START_JOB)).toHaveLength(2);
    await h.drain();
    expect(await status(h, onItsWay, late.id)).toEqual(["queued", "queued"]);
    expect((await h.service.get(ORG, id)).heldRuns).toBe(2);
  });

  it("[TC-PDFLOW-941] who waited behind a run it holds starts at once, whoever switched it off", async () => {
    const h = await engineFixture();
    const group = (name: string, mode: string) => ({ concurrency: { group: name, mode } });
    await go(h, await made(h, holding("Reader", group("release", "shared"))));
    const id = await made(h, holding("Deploy", group("release", "exclusive")));
    const held = await go(h, id);
    const behind = await go(h, await made(h, holding("Other", group("release", "shared"))));
    expect(await status(h, held, behind)).toEqual(["queued", "queued"]);
    h.clock.now += 1_000;
    await h.service.setEnabled(ORG, id, OWNER, false);
    await h.drain();
    expect(await status(h, held, behind)).toEqual(["queued", "running"]);

    // By the end of its own run, which was in another group: the workflow was changed since it started.
    const own = await made(h, running("Moved", "ship", { ...FAILED, ...group("before", "exclusive") }));
    await go(h, own);
    await h.service.update(ORG, own, OWNER, running("Moved", "ship", { ...FAILED, ...group("release", "exclusive") }));
    const next = await go(h, own);
    const last = await go(h, await made(h, holding("Last", group("release", "shared"))));
    expect(await status(h, next, last)).toEqual(["queued", "queued"]);
    await h.answer("ship", { exitCode: 1 });
    expect((await row(h, own)).enabled).toBe(false);
    expect(await status(h, next, last)).toEqual(["queued", "running"]);
  });

  it("[TC-PDFLOW-941] a wait that may not be is not ended as busy while the workflow is off", async () => {
    const h = await engineFixture();
    const id = await made(h, holding("Deploy", { concurrency: { group: "release", mode: "exclusive", maxRuns: 1, waitMinutes: 0 } }));
    const first = await go(h, id);
    const held = await go(h, id);
    expect(await status(h, first, held)).toEqual(["running", "queued"]);
    // [TC-PDWEB-475] It waits for another run, not for a person to switch the workflow on.
    expect((await h.service.getRun(ORG, held)).held).toBe(false);
    h.clock.now += 1_000;
    await h.service.setEnabled(ORG, id, OWNER, false);
    await h.choose(first, "ok");
    await go(h, await made(h, holding("Other", { concurrency: { group: "release", mode: "exclusive" } })));
    await h.engine.start({ runId: held });
    expect(await h.run(held)).toMatchObject({ status: "queued", code: null });
  });

  it("[TC-PDFLOW-941] however many runs wait in workflows that are off, the sweep and an end still wake another's", async () => {
    const h = await engineFixture();
    const id = await made(h, holding("Off", {}));
    const first = await go(h, id);
    await h.choose(first, "ok");
    const like = await h.run(first);
    const repo = h.db.getRepository(WorkflowRun);
    const old = new Date(h.clock.now);
    await h.service.setEnabled(ORG, id, OWNER, false);
    // More than either read takes, all older than the one that can start.
    const held = Array.from({ length: 210 }, () => ({ ...like, triggerData: null, inputs: {}, id: crypto.randomUUID(), status: "queued" as const, startedAt: null, finishedAt: null, createdAt: old, updatedAt: old }));
    for (let from = 0; from < held.length; from += 30) await repo.insert(held.slice(from, from + 30));
    const one = await made(h, holding("On", ONE));
    const ahead = await go(h, one);
    const next = await go(h, one);
    await h.choose(ahead, "ok");
    expect(await status(h, next)).toEqual(["running"]);

    const lost = await go(h, one);
    await repo.update({ id: next }, { status: "succeeded", finishedAt: new Date(h.clock.now) });
    h.clock.now += 30 * MINUTE;
    await h.engine.sweep();
    await h.drain();
    expect(await status(h, lost)).toEqual(["running"]);
    expect(await repo.count({ where: { workflowId: id, status: "queued" } })).toBe(held.length);
  });
});
