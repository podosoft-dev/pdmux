import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { closeEngines, dropSchema, engineFixture, holding, ORG, OWNER, type EngineFixture } from "./run-places.fixture";
import { WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

/** How long a run has waited for its lock group, and which process may end one that does not wait. */
setDefaultTimeout(20_000);
afterEach(closeEngines);
afterAll(dropSchema);

const MINUTE = 60_000;
const ALONE = { concurrency: { group: "release", mode: "exclusive" } };
const waits = (waitMinutes: number, noticeMinutes?: number) => ({ concurrency: { ...ALONE.concurrency, waitMinutes, ...(noticeMinutes === undefined ? {} : { noticeMinutes }) } });
const OTHER: WorkflowActor = { id: "other", name: "Other", canManage: false };

async function go(h: EngineFixture, id: string, actor = OWNER): Promise<string> {
  h.clock.now += 1_000;
  const run = await h.service.runManual(ORG, id, actor, {});
  await h.drain();
  return run.id;
}

async function after(h: EngineFixture, ms: number): Promise<void> {
  h.clock.now += ms;
  await h.engine.sweep();
  await h.drain();
}

interface Returned {
  h: EngineFixture;
  /** The run that left the line for its owner's limit and came back. */
  run: string;
  holder: string;
  /** When it first got in line. */
  place: Date;
  backAt: number;
}

/**
 * A run in line whose owner's last place goes to another run: it leaves the line when the holder ends. Two hours later, with
 * the group free all the while, another run takes it, the owner has room again, and the run gets back in line.
 */
async function backInLine(waitMinutes: number, noticeMinutes?: number): Promise<Returned> {
  const h = await engineFixture();
  const plain = (await h.service.create(ORG, OTHER, holding("Plain"))).id;
  const issue = (await h.service.create(ORG, OTHER, holding("Issue", waits(waitMinutes, noticeMinutes)))).id;
  const deploy = (await h.service.create(ORG, OWNER, holding("Deploy", ALONE))).id;
  const full: string[] = [];
  for (let n = 0; n < 4; n++) full.push(await go(h, plain, OTHER));
  const first = await go(h, deploy);
  const run = await go(h, issue, OTHER);
  const { lockWaitSince: place, ...lined } = await h.run(run);
  expect(lined).toMatchObject({ status: "queued", lockWaiting: true });
  full.push(await go(h, plain, OTHER));
  await h.choose(first, "ok");
  expect(await h.run(run)).toMatchObject({ status: "queued", lockWaiting: false });
  await after(h, 120 * MINUTE);
  expect((await h.run(run)).status).toBe("queued");
  const holder = await go(h, deploy);
  await h.choose(full[0]!, "ok");
  expect(await h.run(run)).toMatchObject({ status: "queued", lockWaiting: true });
  return { h, run, holder, place: place!, backAt: h.clock.now };
}

describe("[TC-PDAUTO-243] the wait for a lock group is the time in its line", () => {
  it("[TC-PDAUTO-243] a run that left the line and came back waits from when it got back in, and says so", async () => {
    const { h, run, backAt } = await backInLine(30);
    await after(h, 10_000);
    expect(await h.run(run)).toMatchObject({ status: "queued", lockWaiting: true, code: null });
    const view = (await h.service.getRun(ORG, run, OTHER)).group;
    expect(view).toMatchObject({ state: "waiting", since: new Date(backAt).toISOString(), expiresAt: new Date(backAt + 30 * MINUTE).toISOString() });
    // Still in line half an hour on: now it ends.
    await after(h, 29 * MINUTE);
    expect((await h.run(run)).status).toBe("queued");
    await after(h, MINUTE);
    expect(await h.run(run)).toMatchObject({ status: "cancelled", code: "GROUP_WAIT_EXPIRED" });
  });

  it("[TC-PDAUTO-243] being looked at again in the line does not start its wait anew", async () => {
    const h = await engineFixture();
    await go(h, (await h.service.create(ORG, OWNER, holding("Deploy", ALONE))).id);
    const run = await go(h, (await h.service.create(ORG, OWNER, holding("Issue", waits(30)))).id);
    for (let n = 0; n < 2; n++) {
      h.clock.now += 14 * MINUTE;
      await h.engine.start({ runId: run });
      await h.drain();
    }
    expect(await h.run(run)).toMatchObject({ status: "queued", lockWaiting: true });
    await after(h, 3 * MINUTE);
    expect(await h.run(run)).toMatchObject({ status: "cancelled", code: "GROUP_WAIT_EXPIRED" });
  });

  it("[TC-PDAUTO-243] nobody is told that it waits long before it has, and its start says how long it waited", async () => {
    const { h, run, holder } = await backInLine(600, 30);
    await after(h, 10_000);
    expect((await h.run(run)).lockNoticeAt).toBeNull();
    await h.choose(holder, "ok");
    expect((await h.run(run)).status).toBe("running");
    const started = h.audits.filter((entry) => entry.action === "workflow.run.start" && entry.metadata?.runId === run);
    expect(started).toHaveLength(1);
    expect(started[0]?.metadata?.lockWaitedSeconds).toBe(10);
  });

  it("[TC-PDAUTO-243] its place in the line stays the one it first had", async () => {
    const { h, run, holder, place } = await backInLine(600);
    // One that came in meanwhile, put in line before the run came back.
    const later = await go(h, (await h.service.create(ORG, OWNER, holding("Later", waits(600)))).id);
    const meanwhile = new Date(place.getTime() + MINUTE);
    await h.db.getRepository(WorkflowRun).update({ id: later }, { lockWaitSince: meanwhile, lockLineSince: meanwhile });
    expect((await h.service.lockGroups(ORG)).find((group) => group.name === "release")?.waiting.map((each) => each.runId)).toEqual([run, later]);
    await h.choose(holder, "ok");
    expect([(await h.run(run)).status, (await h.run(later)).status]).toEqual(["running", "queued"]);
  });

  it("[TC-PDAUTO-243] a run put in line before this was written down waits from its place, as before", async () => {
    const h = await engineFixture();
    await go(h, (await h.service.create(ORG, OWNER, holding("Deploy", ALONE))).id);
    const run = await go(h, (await h.service.create(ORG, OWNER, holding("Issue", waits(30)))).id);
    await h.db.getRepository(WorkflowRun).update({ id: run }, { lockLineSince: null });
    await after(h, 31 * MINUTE);
    expect(await h.run(run)).toMatchObject({ status: "cancelled", code: "GROUP_WAIT_EXPIRED" });
  });
});

describe("[TC-PDAUTO-244] a run that does not wait is ended only where it was found", () => {
  it("[TC-PDAUTO-244] a run another process has just started is not ended as GROUP_BUSY", async () => {
    const h = await engineFixture();
    const holder = await go(h, (await h.service.create(ORG, OWNER, holding("Deploy", ALONE))).id);
    const { id } = await h.service.create(ORG, OWNER, holding("Issue", waits(0)));
    h.clock.now += 1_000;
    const run = await h.service.runManual(ORG, id, OWNER, {});
    h.jobs.splice(0);
    // Between finding the group taken and the write that ends the run: the holder ends, and the other process starts the run.
    const engine = h.engine as unknown as { finishRun: (...args: unknown[]) => Promise<boolean> };
    const finish = engine.finishRun.bind(h.engine);
    const seen: string[] = [];
    engine.finishRun = async (...args) => {
      if (args[2] === "GROUP_BUSY") {
        engine.finishRun = finish;
        await h.choose(holder, "ok");
        seen.push((await h.run(run.id)).status);
      }
      return finish(...args);
    };
    await h.engine.start({ runId: run.id });
    await h.drain();
    expect(seen).toEqual(["running"]);
    expect(await h.run(run.id)).toMatchObject({ status: "running", code: null });
    // Left alone, it ends as before.
    const busy = await go(h, id);
    expect(await h.run(busy)).toMatchObject({ status: "cancelled", code: "GROUP_BUSY" });
  });
});
