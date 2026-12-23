import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import type { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { FakeRepository } from "../testing/fake-repository";
import { closeEngines, dropSchema, engineFixture, holding, ORG, OWNER, refusalOf, type EngineFixture } from "./run-places.fixture";
import type { WorkflowActor } from "./workflows.service";

setDefaultTimeout(20_000);
afterEach(closeEngines);
afterAll(dropSchema);

const ELSEWHERE = "org-elsewhere";

/** The engine over the settings as they are stored, told of a raised limit as the workflow module tells it. */
async function server(told = true): Promise<EngineFixture & { settings: FleetSettingsService }> {
  const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
  const h = await engineFixture(undefined, { settings });
  if (told) settings.onRunLimitRaised((organizationId) => h.engine.runLimitRaised(organizationId));
  return Object.assign(h, { settings });
}

const made = async (h: EngineFixture, extra: Record<string, unknown> = {}, organizationId = ORG, owner: WorkflowActor = OWNER): Promise<string> =>
  (await h.service.create(organizationId, owner, holding("Hold", extra))).id;

/** Asks for `count` runs, one after another, and lets the queue settle. */
async function go(h: EngineFixture, workflowId: string, count: number, organizationId = ORG, owner: WorkflowActor = OWNER): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    h.clock.now += 1_000;
    ids.push((await h.service.runManual(organizationId, workflowId, owner, {})).id);
    await h.drain();
  }
  return ids;
}
const status = (h: EngineFixture, ids: string[]): Promise<string[]> => Promise.all(ids.map(async (id) => (await h.run(id)).status));
const going = async (h: EngineFixture, ids: string[]): Promise<number> => (await status(h, ids)).filter((one) => one === "running").length;

describe("how many runs of one owner go at once", () => {
  it("[TC-PDAUTO-736] is 5 where nobody set it, where it cannot be read, and where the answer lacks it", async () => {
    const unread = async (): Promise<never> => { throw new Error("The database is away"); };
    const older = async () => ({ automationPaused: false }) as never;
    for (const h of [await server(), await engineFixture(undefined, { settings: { resolve: unread } }), await engineFixture(undefined, { settings: { resolve: older } })]) {
      const id = await made(h);
      const runs: string[] = [];
      for (let n = 0; n < 7; n++) runs.push((await h.service.runManual(ORG, id, OWNER, {})).id);
      // Only the starts: what a step does with settings that cannot be read is its own matter.
      for (const runId of runs) await h.engine.start({ runId });
      expect(await status(h, runs)).toEqual([...Array(5).fill("running"), "queued", "queued"]);
      expect((await h.engine.queueReasons([await h.run(runs[6]!)])).get(runs[6]!)).toEqual({ code: "OWNER_LIMIT", limit: 5, open: 5 });
    }
  });

  it("[TC-PDAUTO-737] raised, lets the runs that waited start at once, and none past the new limit", async () => {
    const h = await server();
    const runs = await go(h, await made(h), 9);
    expect(await going(h, runs)).toBe(5);
    await h.settings.update(ORG, { workflowRunsPerOwner: 7 });
    await h.drain();
    expect(await status(h, runs)).toEqual([...Array(7).fill("running"), "queued", "queued"]);
    expect((await h.service.getRun(ORG, runs[8]!)).queueReason).toEqual({ code: "OWNER_LIMIT", limit: 7, open: 7 });
  });

  it("[TC-PDAUTO-737] raised, reaches the waiting runs by the minute's sweep when the wake was lost", async () => {
    const h = await server(false);
    const runs = await go(h, await made(h), 6);
    await h.settings.update(ORG, { workflowRunsPerOwner: 6 });
    await h.drain();
    expect(await going(h, runs)).toBe(5);
    await h.pass(60_001);
    await h.engine.sweep();
    await h.drain();
    expect(await going(h, runs)).toBe(6);
  });

  it("[TC-PDAUTO-737] lowered, leaves what goes alone and starts nothing until fewer go", async () => {
    const h = await server();
    const runs = await go(h, await made(h), 6);
    await h.settings.update(ORG, { workflowRunsPerOwner: 2 });
    await h.drain();
    expect(await status(h, runs)).toEqual([...Array(5).fill("running"), "queued"]);
    for (const [ended, late] of [[0, "queued"], [1, "queued"], [2, "queued"], [3, "running"]] as const) {
      await h.choose(runs[ended]!, "ok");
      expect([ended, await status(h, [runs[ended]!, runs[5]!])]).toEqual([ended, ["succeeded", late]]);
    }
  });

  it("[TC-PDAUTO-737] is told to the engine only when it was raised", async () => {
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    const told: string[] = [];
    settings.onRunLimitRaised(async (organizationId) => { told.push(`${organizationId}:${(await settings.resolve(organizationId)).workflowRunsPerOwner}`); });
    for (const workflowRunsPerOwner of [5, 8, 8, 3, 4]) await settings.update("a", { workflowRunsPerOwner });
    await settings.update("a", { metricRetentionDays: 9 });
    expect(told).toEqual(["a:8", "a:4"]);
  });

  it("[TC-PDAUTO-738] is kept to by starts that overlap", async () => {
    const h = await server();
    const alone = await made(h);
    const grouped = await made(h, { concurrency: { group: "release", mode: "shared" } });
    const runs = await go(h, alone, 3);
    const late: string[] = [];
    for (const id of [alone, grouped, alone, grouped, alone, grouped]) late.push((await h.service.runManual(ORG, id, OWNER, {})).id);
    // Every one of them counts before any of them starts.
    await Promise.all(late.map((runId) => h.engine.start({ runId })));
    expect(await going(h, [...runs, ...late])).toBe(5);
    // Whoever found no place waits; nobody was ended for a lock group that was free.
    expect((await status(h, late)).filter((one) => one === "queued")).toHaveLength(4);
    await h.drain();
    expect(await going(h, [...runs, ...late])).toBe(5);
  });

  it("[TC-PDAUTO-739] counts each organization's runs apart, by that organization's own limit", async () => {
    const h = await server();
    await h.settings.update(ELSEWHERE, { workflowRunsPerOwner: 2 });
    const here = await go(h, await made(h), 6);
    const there = await go(h, await made(h, {}, ELSEWHERE), 3, ELSEWHERE);
    expect(await status(h, here)).toEqual([...Array(5).fill("running"), "queued"]);
    expect(await status(h, there)).toEqual(["running", "running", "queued"]);
    const reasons = await h.engine.queueReasons([await h.run(here[5]!), await h.run(there[2]!)]);
    expect([reasons.get(here[5]!), reasons.get(there[2]!)]).toEqual([{ code: "OWNER_LIMIT", limit: 5, open: 5 }, { code: "OWNER_LIMIT", limit: 2, open: 2 }]);
    // One that ends there makes no room here.
    await h.choose(there[0]!, "ok");
    expect(await status(h, [here[5]!, there[2]!])).toEqual(["queued", "running"]);
  });

  it("[TC-PDAUTO-739] holds a run that a person starts past its lock group's line, with the number that was set", async () => {
    const h = await server();
    await h.settings.update(ORG, { workflowRunsPerOwner: 2 });
    await go(h, await made(h, { concurrency: { group: "release", mode: "exclusive" } }), 1);
    const [waits] = await go(h, await made(h, { concurrency: { group: "release", mode: "shared" } }), 1);
    await go(h, await made(h), 1);
    const { revision, lockWaiting } = await h.run(waits!);
    expect(lockWaiting).toBe(true);
    expect(await refusalOf(h.service.startNow(ORG, waits!, OWNER, revision))).toMatchObject({ code: "OWNER_RUN_LIMIT", status: 409 });
    await h.settings.update(ORG, { workflowRunsPerOwner: 3 });
    await h.drain();
    expect((await h.service.startNow(ORG, waits!, OWNER, (await h.run(waits!)).revision)).run.status).toBe("running");
  });
});

describe("an owner of one organization that set nothing", () => {
  it("[TC-PDAUTO-779] starts and waits as before: the sixth waits, and what is paused or another owner's does not count", async () => {
    const h = await engineFixture();
    const id = await made(h);
    const runs = await go(h, id, 6);
    expect(await status(h, runs)).toEqual([...Array(5).fill("running"), "queued"]);
    const other: WorkflowActor = { ...OWNER, id: "other", name: "Other" };
    expect(await status(h, await go(h, await made(h, {}, ORG, other), 1, ORG, other))).toEqual(["running"]);
    // The oldest that waits starts when one ends.
    const [last] = await go(h, id, 1);
    await h.choose(runs[0]!, "ok");
    expect(await status(h, [runs[0]!, runs[5]!, last!])).toEqual(["succeeded", "running", "queued"]);
    // A paused run gives its owner's place to the next, and takes it again without asking.
    await h.service.pauseRun(ORG, runs[1]!, OWNER, (await h.run(runs[1]!)).revision);
    await h.pass(60_001);
    await h.engine.sweep();
    await h.drain();
    expect(await status(h, [runs[1]!, last!])).toEqual(["paused", "running"]);
    await h.service.resumeRun(ORG, runs[1]!, OWNER, (await h.run(runs[1]!)).revision);
    await h.drain();
    expect(await going(h, [...runs, last!])).toBe(6);
  });
});
