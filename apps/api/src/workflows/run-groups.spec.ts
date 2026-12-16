import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { closeEngines, dropSchema, engineFixture, holding, ORG, OWNER, refusalOf, running, type EngineFixture } from "./run-places.fixture";
import { frontOfLine } from "./run-groups";
import { WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

setDefaultTimeout(20_000);
afterEach(closeEngines);
afterAll(dropSchema);

const MINUTE = 60_000;
const SHARED = { concurrency: { group: "release", mode: "shared" } };
const ALONE = { concurrency: { group: "release", mode: "exclusive" } };
const SCHEDULE = { type: "trigger.schedule", config: { cron: "*/5 * * * *" } };
const OTHER: WorkflowActor = { id: "other", name: "Other", canManage: false, person: true };
const ADMIN: WorkflowActor = { id: "admin", name: "Admin", canManage: true, person: true };

async function made(h: EngineFixture, definition: unknown, owner = OWNER, org = ORG): Promise<string> {
  return (await h.service.create(org, owner, definition)).id;
}

/** Starts a run by hand and lets the queue settle. The clock moves a little, so no two runs got in line at once. */
async function go(h: EngineFixture, workflowId: string, actor = OWNER, org = ORG): Promise<string> {
  h.clock.now += 1_000;
  const run = await h.service.runManual(org, workflowId, actor, {});
  await h.drain();
  return run.id;
}

async function status(h: EngineFixture, ...ids: string[]): Promise<string[]> {
  return Promise.all(ids.map(async (id) => (await h.run(id)).status));
}

/** A command that fails its run, with a clean-up of one command after it. */
function withCleanup(name: string, command: string, extra: Record<string, unknown>): Record<string, unknown> {
  const base = running(name, command, extra) as { nodes: unknown[]; edges: unknown[] };
  const exec = (base.nodes[1] as { config: Record<string, unknown> }).config;
  return {
    ...base,
    nodes: [...base.nodes, { id: "tidy", type: "cleanup.start", position: { x: 0, y: 0 }, config: {} }, { id: "undo", type: "host.exec", position: { x: 0, y: 0 }, config: { ...exec, command: "undo" } }],
    edges: [...base.edges, { id: "c0", from: "tidy", to: "undo", when: "success" }],
  };
}

describe("concurrency.group", () => {
  it("[TC-PDFLOW-912] an exclusive run waits for the shared run of another workflow, and starts when it has ended", async () => {
    const h = await engineFixture();
    const issue = await go(h, await made(h, holding("Issue", SHARED)));
    const deploy = await go(h, await made(h, holding("Deploy", ALONE)));
    expect(await status(h, issue, deploy)).toEqual(["running", "queued"]);
    expect(await h.run(deploy)).toMatchObject({ lockWaiting: true, lockTakenAt: null });
    await h.choose(issue, "ok");
    expect(await status(h, issue, deploy)).toEqual(["succeeded", "running"]);
    expect(await h.run(deploy)).toMatchObject({ lockWaiting: false });
    const started = h.audits.filter((entry) => entry.action === "workflow.run.start").at(-1);
    expect(started?.metadata).toMatchObject({ lockGroup: "release", lockMode: "exclusive", lockWaitedSeconds: 0 });
  });

  it("[TC-PDFLOW-913] a shared run that comes while an exclusive one waits goes behind it", async () => {
    const h = await engineFixture();
    const issues = await made(h, holding("Issue", SHARED));
    const first = await go(h, issues);
    const deploy = await go(h, await made(h, holding("Deploy", ALONE)));
    const second = await go(h, issues);
    const third = await go(h, issues);
    expect(await status(h, first, deploy, second, third)).toEqual(["running", "queued", "queued", "queued"]);
    await h.choose(first, "ok");
    expect(await status(h, deploy, second, third)).toEqual(["running", "queued", "queued"]);
    // Every shared run that stood behind it starts, not only the first.
    await h.choose(deploy, "ok");
    expect(await status(h, deploy, second, third)).toEqual(["succeeded", "running", "running"]);
  });

  it("[TC-PDFLOW-913] of the line shared, exclusive, shared only the first is woken", async () => {
    const h = await engineFixture();
    const issues = await made(h, holding("Issue", SHARED));
    const held = await go(h, await made(h, holding("Deploy", ALONE)));
    const line = [await go(h, issues), await go(h, await made(h, holding("Migrate", ALONE))), await go(h, issues)];
    await h.service.cancelRun(ORG, held, OWNER);
    expect((await frontOfLine(h.db.getRepository(WorkflowRun), ORG, "release")).map((run) => run.id)).toEqual([line[0]!]);
    await h.drain();
    expect(await status(h, ...line)).toEqual(["running", "queued", "queued"]);
  });

  it("[TC-PDFLOW-914] two shared runs of the group go together", async () => {
    const h = await engineFixture();
    const runs = [await go(h, await made(h, holding("Issue", SHARED))), await go(h, await made(h, holding("Review", SHARED)))];
    expect(await status(h, ...runs)).toEqual(["running", "running"]);
  });

  it("[TC-PDFLOW-915] a group of the same name in another organization is another group", async () => {
    const h = await engineFixture();
    const there = "organization:other";
    const deploy = await go(h, await made(h, holding("Deploy", ALONE)));
    const theirs = await go(h, await made(h, holding("Deploy", ALONE), OWNER, there), OWNER, there);
    expect(await status(h, deploy, theirs)).toEqual(["running", "running"]);
    expect((await h.service.lockGroups(there)).map((group) => [group.name, group.holders.map((holder) => holder.runId)])).toEqual([["release", [theirs]]]);
  });

  it("[TC-PDFLOW-917] the group is free however the run that held it ends", async () => {
    const h = await engineFixture();
    const holder = await made(h, running("Deploy", "make", ALONE));
    const handing = await made(h, { ...holding("Hand", ALONE), nodes: [
      { id: "start", type: "trigger.manual", position: { x: 0, y: 0 }, config: {} },
      { id: "cmd", type: "host.exec", position: { x: 0, y: 0 }, config: { hostId: "11111111-1111-4111-8111-111111111111", command: "look" } },
      { id: "over", type: "handoff", position: { x: 0, y: 0 }, config: { message: "Look at it" } },
    ], edges: [{ id: "e0", from: "start", to: "cmd", when: "success" }, { id: "e1", from: "cmd", to: "over", when: "success" }] });
    const waiter = await made(h, holding("Issue", SHARED));
    const ends: Array<[string, string, (id: string) => Promise<unknown>]> = [
      [holder, "failed", () => h.answer("make", { exitCode: 2 })],
      [holder, "cancelled", (id) => h.service.cancelRun(ORG, id, OWNER)],
      [handing, "handed-over", () => h.answer("look")],
    ];
    for (const [workflow, end, finish] of ends) {
      const held = await go(h, workflow);
      const waits = await go(h, waiter);
      expect(await status(h, held, waits)).toEqual(["running", "queued"]);
      await finish(held);
      await h.drain();
      expect(await status(h, held, waits)).toEqual([end, "running"]);
      await h.choose(waits, "ok");
    }
  });

  it("[TC-PDFLOW-918] a run in clean-up still holds the group; its end frees it", async () => {
    const h = await engineFixture();
    const deploy = await go(h, await made(h, withCleanup("Deploy", "make", ALONE)));
    const issue = await go(h, await made(h, holding("Issue", SHARED)));
    await h.answer("make", { exitCode: 2 });
    expect(await h.run(deploy)).toMatchObject({ status: "failed", cleanupStatus: "running" });
    expect(await status(h, issue)).toEqual(["queued"]);
    expect((await h.service.getRun(ORG, issue)).group?.blockedBy.map((blocker) => [blocker.runId, blocker.status])).toEqual([[deploy, "failed"]]);
    await h.answer("undo");
    expect(await h.run(deploy)).toMatchObject({ status: "failed", cleanupStatus: "succeeded" });
    expect(await status(h, issue)).toEqual(["running"]);
  });

  it("[TC-PDFLOW-919] a run that waits on an approval, is paused or needs attention keeps the group", async () => {
    const h = await engineFixture();
    const deploy = await made(h, holding("Deploy", ALONE));
    const held = await go(h, deploy);
    const waits = await go(h, await made(h, holding("Issue", SHARED)));
    expect((await h.steps(held)).get("ask")).toMatchObject({ status: "waiting" });
    expect(await status(h, waits)).toEqual(["queued"]);
    await h.service.pauseRun(ORG, held, OWNER, (await h.run(held)).revision);
    await h.pass(2 * MINUTE);
    await h.engine.sweep();
    await h.drain();
    expect(await status(h, held, waits)).toEqual(["paused", "queued"]);
    await h.service.cancelRun(ORG, held, OWNER);
    await h.drain();
    await h.choose(waits, "ok");
    const stuck = await go(h, await made(h, running("Build", "make", ALONE)));
    await h.answer("make", { exitCode: -1, code: "AGENT_SILENT", message: "no answer" });
    const again = await go(h, deploy);
    expect(await status(h, stuck, again)).toEqual(["needs-attention", "queued"]);
  });

  it("[TC-PDFLOW-920] a run that waits for its start approval neither holds the group nor stands in line", async () => {
    const h = await engineFixture();
    const id = await made(h, holding("Deploy", { ...ALONE, requireStartApproval: true }, { type: "trigger.webhook", config: {} }));
    const { workflow } = { workflow: await h.service.get(ORG, id) };
    expect(workflow.concurrencyGroup).toEqual({ name: "release", mode: "exclusive", waiting: 0 });
    const { token } = await h.service.rotateWebhook(ORG, id, OWNER);
    const { run } = await h.service.receiveWebhook(token, new Headers({ "content-type": "application/json" }), "{}", async () => true);
    await h.drain();
    expect(await h.run(run.id)).toMatchObject({ status: "pending", lockGroup: "release", lockWaiting: false, lockTakenAt: null });
    expect((await h.service.getRun(ORG, run.id)).group).toMatchObject({ state: "none", since: null });
    const issue = await go(h, await made(h, holding("Issue", SHARED)));
    expect(await status(h, issue)).toEqual(["running"]);
    // Approved, it gets in line behind the run that started meanwhile.
    const gate = [...(await h.steps(run.id)).values()].find((step) => step.wakeKind === "approval")!;
    await h.engine.decide(gate, "approve", { id: OWNER.id, name: OWNER.name, person: true });
    await h.drain();
    expect(await h.run(run.id)).toMatchObject({ status: "queued", lockWaiting: true });
  });

  it("[TC-PDFLOW-921] an exclusive run its owner has no room for lets shared runs by, and keeps its place in the line", async () => {
    const h = await engineFixture();
    const plain = await made(h, holding("Plain"), OTHER);
    const full: string[] = [];
    for (let n = 0; n < 4; n++) full.push(await go(h, plain, OTHER));
    const issues = await made(h, holding("Issue", SHARED));
    const first = await go(h, issues);
    const deploy = await go(h, await made(h, holding("Deploy", ALONE), OTHER), OTHER);
    const later = await go(h, await made(h, holding("Later", ALONE)));
    expect(await h.run(deploy)).toMatchObject({ status: "queued", lockWaiting: true });
    // Its owner's fifth place goes to another run while it waits; then its turn comes and it has no room.
    full.push(await go(h, plain, OTHER));
    const second = await go(h, issues);
    await h.service.cancelRun(ORG, later, OWNER);
    await h.drain();
    await h.choose(first, "ok");
    expect(await h.run(deploy)).toMatchObject({ status: "queued", lockWaiting: false });
    expect(await status(h, second)).toEqual(["running"]);
    // Another exclusive run lines up while it is out. When its owner has room again, it is ahead of that one.
    const behind = await go(h, await made(h, holding("Behind", ALONE)));
    await h.choose(full[0]!, "ok");
    expect(await h.run(deploy)).toMatchObject({ status: "queued", lockWaiting: true });
    expect((await h.service.getRun(ORG, behind)).group?.blockedBy.map((blocker) => blocker.runId)).toEqual([second, deploy]);
    await h.choose(second, "ok");
    expect(await status(h, deploy, behind)).toEqual(["running", "queued"]);
  });

  it("[TC-PDFLOW-922] maxRuns is looked at first: three shared runs of one workflow, and exclusive ones one at a time", async () => {
    const h = await engineFixture();
    const issues = await made(h, holding("Issue", { concurrency: { ...SHARED.concurrency, maxRuns: 3 } }));
    const runs = [await go(h, issues), await go(h, issues), await go(h, issues), await go(h, issues)];
    expect(await status(h, ...runs)).toEqual(["running", "running", "running", "queued"]);
    // Held back by its own workflow's limit, it is not in the group's line, so nobody waits behind it.
    expect((await h.run(runs[3]!)).lockWaiting).toBe(false);
    for (const id of runs.slice(0, 3)) await h.service.cancelRun(ORG, id, OWNER);
    await h.drain();
    await h.choose(runs[3]!, "ok");
    const deploys = await made(h, holding("Deploy", { concurrency: { ...ALONE.concurrency, maxRuns: 3 } }));
    const alone = [await go(h, deploys), await go(h, deploys)];
    expect(await status(h, ...alone)).toEqual(["running", "queued"]);
  });

  it("[TC-PDFLOW-923] a schedule's tick while the group is taken makes one run that waits, and the next tick none", async () => {
    const h = await engineFixture();
    const deploy = await go(h, await made(h, holding("Deploy", ALONE)));
    const id = await made(h, holding("Issue", SHARED, SCHEDULE));
    const ticks = async (): Promise<WorkflowRun[]> => h.db.getRepository(WorkflowRun).find({ where: { workflowId: id }, order: { createdAt: "ASC" } });
    for (let tick = 0; tick < 3; tick++) {
      h.clock.now += 5 * MINUTE;
      await h.engine.start({ workflowId: id, scheduled: true });
      await h.drain();
    }
    expect((await ticks()).map((run) => run.status)).toEqual(["queued"]);
    await h.choose(deploy, "ok");
    expect((await ticks()).map((run) => run.status)).toEqual(["running"]);
    // It runs now, and nothing waits: the next tick makes its own run, which goes beside it.
    h.clock.now += 5 * MINUTE;
    await h.engine.start({ workflowId: id, scheduled: true });
    await h.drain();
    expect((await ticks()).map((run) => run.status)).toEqual(["running", "running"]);
  });

  it("[TC-PDFLOW-924] a schedule without a group is skipped at maxRuns as before", async () => {
    const h = await engineFixture();
    const id = await made(h, holding("Issue", { concurrency: { maxRuns: 1 } }, SCHEDULE));
    for (let tick = 0; tick < 3; tick++) {
      h.clock.now += 5 * MINUTE;
      await h.engine.start({ workflowId: id, scheduled: true });
      await h.drain();
    }
    expect(await h.db.getRepository(WorkflowRun).count({ where: { workflowId: id } })).toBe(1);
  });

  it("[TC-PDFLOW-925] waitMinutes 0 does not wait: a start ends as GROUP_BUSY and a tick makes no run", async () => {
    const h = await engineFixture();
    const deploy = await go(h, await made(h, holding("Deploy", ALONE)));
    const by = await go(h, await made(h, holding("Issue", { concurrency: { ...SHARED.concurrency, waitMinutes: 0 } })));
    expect(await h.run(by)).toMatchObject({ status: "cancelled", code: "GROUP_BUSY", startedAt: null, lockWaiting: false, lockTakenAt: null });
    const scheduled = await made(h, holding("Poll", { concurrency: { ...SHARED.concurrency, waitMinutes: 0 } }, SCHEDULE));
    await h.engine.start({ workflowId: scheduled, scheduled: true });
    await h.drain();
    expect(await h.db.getRepository(WorkflowRun).count({ where: { workflowId: scheduled } })).toBe(0);
    await h.choose(deploy, "ok");
    h.clock.now += 5 * MINUTE;
    await h.engine.start({ workflowId: scheduled, scheduled: true });
    await h.drain();
    expect(await h.db.getRepository(WorkflowRun).count({ where: { workflowId: scheduled, status: "running" } })).toBe(1);
  });

  it("[TC-PDFLOW-926] a run that waited a day ends as GROUP_WAIT_EXPIRED, without its clean-up", async () => {
    const h = await engineFixture();
    await go(h, await made(h, holding("Deploy", ALONE)));
    const waits = await go(h, await made(h, withCleanup("Issue", "make", SHARED)));
    const short = await go(h, await made(h, holding("Poll", { concurrency: { ...SHARED.concurrency, waitMinutes: 30 } })));
    const sweepAt = async (minutes: number): Promise<void> => {
      h.clock.now += minutes * MINUTE;
      await h.engine.sweep();
      await h.drain();
    };
    await sweepAt(29);
    expect(await status(h, waits, short)).toEqual(["queued", "queued"]);
    await sweepAt(2);
    expect(await h.run(short)).toMatchObject({ status: "cancelled", code: "GROUP_WAIT_EXPIRED" });
    await sweepAt(24 * 60 - 40);
    expect(await status(h, waits)).toEqual(["queued"]);
    await sweepAt(10);
    expect(await h.run(waits)).toMatchObject({ status: "cancelled", code: "GROUP_WAIT_EXPIRED", cleanupStatus: "none", startedAt: null });
    expect(await h.steps(waits)).toEqual(new Map());
  });

  it("[TC-PDFLOW-927] a run that waited four hours is told of once, in its own words, and stays as it is", async () => {
    const h = await engineFixture();
    await go(h, await made(h, holding("Deploy", ALONE)));
    const waits = await go(h, await made(h, holding("Issue", SHARED)));
    const told = (): unknown[] => h.notices.filter((notice) => notice.dedupeKey === `group-wait:${waits}`);
    for (const minutes of [239, 2, 60]) {
      h.clock.now += minutes * MINUTE;
      // Two processes may sweep at the same moment; one of them tells.
      await Promise.all([h.engine.sweep(), h.engine.sweep()]);
      await h.drain();
      await Bun.sleep(5);
      expect(told()).toHaveLength(minutes === 239 ? 0 : 1);
    }
    expect(told()[0]).toMatchObject({ event: "workflow.run.needs-attention", title: "Issue: still waiting", path: `/workflows/runs/${waits}` });
    expect(JSON.stringify(told()[0])).toContain("release");
    // A workflow that starts when a run needs attention does not start on it.
    expect((told()[0] as { subject?: unknown }).subject).toBeUndefined();
    expect(await status(h, waits)).toEqual(["queued"]);
  });

  it("[TC-PDFLOW-928] trying a failed run again is refused while another holds the group or waits for it, and changes nothing", async () => {
    const h = await engineFixture();
    const failed = await go(h, await made(h, running("Deploy", "make", ALONE)));
    await h.answer("make", { exitCode: 2 });
    const issue = await go(h, await made(h, holding("Issue", SHARED)));
    const before = await h.run(failed);
    const step = (await h.steps(failed)).get("cmd")!;
    const retry = (): Promise<unknown> => h.service.retryStep(ORG, failed, step.id, OWNER, before.revision);
    expect(await refusalOf(retry())).toMatchObject({ code: "GROUP_BUSY", status: 409, details: { group: "release", runs: [{ runId: issue, status: "running", mode: "shared" }] } });
    expect(await h.run(failed)).toEqual(before);
    expect((await h.steps(failed)).get("cmd")).toEqual(step);
    // One that waits counts too: the retry would take the group from under it.
    const waits = await go(h, await made(h, holding("Later", ALONE)));
    expect((await refusalOf(retry())).details.runs).toMatchObject([{ runId: issue }, { runId: waits, status: "queued" }]);
    await h.service.cancelRun(ORG, waits, OWNER);
    await h.service.cancelRun(ORG, issue, OWNER);
    await h.drain();
    await retry();
    expect(await status(h, failed)).toEqual(["running"]);
    // It holds the group again.
    const next = await go(h, await made(h, holding("Next", SHARED)));
    expect(await status(h, next)).toEqual(["queued"]);
  });

  it("[TC-PDFLOW-928] two failed runs tried again at the same moment: one opens and the other is refused", async () => {
    const h = await engineFixture();
    const failed: string[] = [];
    for (const name of ["deploy", "migrate"]) {
      failed.push(await go(h, await made(h, running(name, name, ALONE))));
      await h.answer(name, { exitCode: 2 });
    }
    expect(await status(h, ...failed)).toEqual(["failed", "failed"]);
    const tries = await Promise.all(failed.map(async (id) => ({ id, step: (await h.steps(id)).get("cmd")!.id, revision: (await h.run(id)).revision })));
    const ended = await Promise.allSettled(tries.map((one) => h.service.retryStep(ORG, one.id, one.step, OWNER, one.revision)));
    expect(ended.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((ended.find((one) => one.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "GROUP_BUSY" });
    expect((await status(h, ...failed)).sort()).toEqual(["failed", "running"]);
  });

  it("[TC-PDFLOW-929] starting without waiting is the owner's or an administrator's, signed in", async () => {
    const h = await engineFixture();
    await go(h, await made(h, holding("Deploy", ALONE)));
    const id = await made(h, holding("Issue", SHARED), OTHER);
    const waits = await go(h, id, OTHER);
    const { revision } = await h.run(waits);
    const key = { id: "key-1", name: "CI" };
    expect(await refusalOf(h.service.startNow(ORG, waits, { ...OTHER, id: "someone" }, revision))).toMatchObject({ code: "WORKFLOW_FORBIDDEN", status: 403 });
    expect(await refusalOf(h.service.startNow(ORG, waits, { ...OTHER, person: false, viaKey: key } as WorkflowActor, revision))).toMatchObject({ code: "APPROVAL_NEEDS_PERSON", status: 403 });
    expect(await refusalOf(h.service.startNow(ORG, waits, { ...ADMIN, person: false, viaKey: key } as WorkflowActor, revision))).toMatchObject({ code: "APPROVAL_NEEDS_PERSON" });
    expect(await status(h, waits)).toEqual(["queued"]);
    expect((await h.service.startNow(ORG, waits, ADMIN, revision)).run.status).toBe("running");
  });

  it("[TC-PDFLOW-930] starting without waiting is for a run in line, and keeps to the owner's limit and maxRuns", async () => {
    const h = await engineFixture();
    const deploy = await go(h, await made(h, holding("Deploy", ALONE)));
    expect(await refusalOf(h.service.startNow(ORG, deploy, OWNER, (await h.run(deploy)).revision))).toMatchObject({ code: "GROUP_NOT_WAITING", status: 409 });
    const issues = await made(h, holding("Issue", { concurrency: { ...SHARED.concurrency, maxRuns: 1 } }), OTHER);
    const [first, second] = [await go(h, issues, OTHER), await go(h, issues, OTHER)];
    const skip = async (id: string): Promise<unknown> => h.service.startNow(ORG, id, OTHER, (await h.run(id)).revision);
    await skip(first);
    expect(await status(h, first, second)).toEqual(["running", "queued"]);
    expect(await refusalOf(skip(second))).toMatchObject({ code: "RUN_LIMIT_REACHED", details: { runs: [{ runId: first }] } });
    await h.service.cancelRun(ORG, first, OTHER);
    const plain = await made(h, holding("Plain"), OTHER);
    for (let n = 0; n < 5; n++) await go(h, plain, OTHER);
    expect((await h.run(second)).lockWaiting).toBe(true);
    expect(await refusalOf(skip(second))).toMatchObject({ code: "OWNER_RUN_LIMIT", status: 409 });
    expect(await status(h, second)).toEqual(["queued"]);
  });

  it("[TC-PDFLOW-931] starting without waiting records who did it and which runs were ahead, and the run holds the group", async () => {
    const h = await engineFixture();
    const deploy = await go(h, await made(h, holding("Deploy", ALONE)));
    const line = await go(h, await made(h, holding("Migrate", ALONE)));
    const waits = await go(h, await made(h, holding("Issue", SHARED)));
    const { run, ahead } = await h.service.startNow(ORG, waits, ADMIN, (await h.run(waits)).revision);
    expect(ahead).toEqual([deploy, line]);
    expect(run.changes).toMatchObject([{ action: "start-now", byId: "admin", byName: "Admin", aheadRunIds: [deploy, line] }]);
    expect(run.group).toMatchObject({ state: "held" });
    // The others are as they were, and the next exclusive run waits for this one as well.
    expect(await status(h, deploy, line)).toEqual(["running", "queued"]);
    await h.choose(deploy, "ok");
    expect(await status(h, line)).toEqual(["queued"]);
    await h.choose(waits, "ok");
    expect(await status(h, line)).toEqual(["running"]);
  });

  it("[TC-PDFLOW-933] a dry run stands in the same line and holds the group", async () => {
    const h = await engineFixture();
    const id = await made(h, holding("Deploy", ALONE));
    const dry = (await h.service.runManual(ORG, id, OWNER, {}, { dryRun: true })).id;
    await h.drain();
    const real = await go(h, id);
    expect(await status(h, dry, real)).toEqual(["running", "queued"]);
    h.clock.now += 1_000;
    const next = (await h.service.runManual(ORG, id, OWNER, {}, { dryRun: true })).id;
    await h.drain();
    expect(await h.run(next)).toMatchObject({ status: "queued", dryRun: true, lockWaiting: true });
  });

  it("[TC-PDFLOW-934] a run started by hand stands in line, also in a workflow that is turned off", async () => {
    const h = await engineFixture();
    const deploy = await go(h, await made(h, holding("Deploy", ALONE)));
    const id = await made(h, holding("Issue", SHARED));
    await h.service.setEnabled(ORG, id, OWNER, false);
    // By hand after it was turned off: one from before would not start (`workflow-pause.spec.ts`).
    h.clock.now += 1_000;
    const run = (await h.service.runManual(ORG, id, OWNER, {}, { allowDisabled: true })).id;
    await h.drain();
    expect(await h.run(run)).toMatchObject({ status: "queued", lockWaiting: true });
    const view = await h.service.getRun(ORG, run);
    expect(view.group).toEqual({
      name: "release", mode: "shared", state: "waiting", since: new Date(h.clock.now).toISOString(), expiresAt: new Date(h.clock.now + 24 * 60 * MINUTE).toISOString(),
      blockedBy: [{ runId: deploy, workflowId: (await h.run(deploy)).workflowId, workflowName: "Deploy", status: "running", mode: "exclusive" }],
    });
    expect((await h.service.lockGroups(ORG))[0]).toMatchObject({ name: "release", holders: [{ runId: deploy }], waiting: [{ runId: run }], workflows: [{ name: "Deploy", mode: "exclusive" }, { name: "Issue", mode: "shared" }] });
    expect((await h.service.list(ORG)).map((row) => row.concurrencyGroup?.waiting)).toEqual([0, 1]);
  });

  it("[TC-PDFLOW-935] a definition without a group is saved and started as before", async () => {
    const h = await engineFixture();
    const { id, definition, concurrencyGroup } = await h.service.create(ORG, OWNER, holding("Plain", { concurrency: { maxRuns: 2 } }));
    expect(definition.concurrency).toEqual({ maxRuns: 2 });
    expect(concurrencyGroup).toBeNull();
    const runs = [await go(h, id), await go(h, id), await go(h, id)];
    expect(await status(h, ...runs)).toEqual(["running", "running", "queued"]);
    expect(await h.run(runs[2]!)).toMatchObject({ lockGroup: null, lockMode: null, lockWaiting: false, lockWaitSince: null, lockTakenAt: null });
    expect((await h.service.getRun(ORG, runs[0]!)).group).toBeNull();
    expect(await h.service.lockGroups(ORG)).toEqual([]);
  });

  it("[TC-PDFLOW-932] nothing takes the group from a run that holds it", async () => {
    const h = await engineFixture();
    const deploy = await go(h, await made(h, holding("Deploy", { concurrency: { ...ALONE.concurrency, waitMinutes: 10_080 } })));
    const waits = await go(h, await made(h, holding("Issue", { concurrency: { ...SHARED.concurrency, waitMinutes: 10_080 } })));
    const { lockTakenAt } = await h.run(deploy);
    // Days later, with the sweep at work, and after its workflow stopped naming the group.
    const { workflowId } = await h.run(deploy);
    await h.service.update(ORG, workflowId, OWNER, holding("Deploy"));
    for (let day = 0; day < 3; day++) {
      h.clock.now += 24 * 60 * MINUTE;
      await h.engine.sweep();
      await h.drain();
    }
    expect(await h.run(deploy)).toMatchObject({ status: "running", lockGroup: "release", lockTakenAt });
    expect(await status(h, waits)).toEqual(["queued"]);
    // Only its end lets go.
    await h.service.cancelRun(ORG, deploy, OWNER);
    await h.drain();
    expect(await status(h, waits)).toEqual(["running"]);
  });
});
