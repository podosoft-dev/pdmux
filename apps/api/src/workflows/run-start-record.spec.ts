import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AddRunStartNotice1797401300000 } from "../migrations/1797401300000-AddRunStartNotice";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { FLOW_STEP_JOB } from "./workflow-engine";
import { WorkflowRun } from "./workflow.entity";

/** That a run began is told once, and the run keeps that it was: whoever wakes its first step, and whatever becomes of that step. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const command = (id: string): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id } });
const one = (extra: Json = {}): Json => flow([command("act")], [["start", "act"]], extra);

interface Told {
  f: EngineRun;
  events: string[];
  /** What the port was asked to tell, also while it hung. */
  asked: string[];
  /** The port takes the next notices and never says that it has them. */
  hangs(on: boolean): void;
  restart(): void;
  begin(raw: Json): Promise<string>;
}
async function told(extra: Parameters<typeof engineRun>[0] = {}): Promise<Told> {
  const f = await engineRun(extra);
  const events: string[] = [];
  const asked: string[] = [];
  const listen = (hang: boolean): void => f.engine.setPorts({ events: {
    run: (_run, what) => { asked.push(what); return hang ? new Promise<void>(() => undefined) : void events.push(what); }, stepFailed: () => undefined, approval: () => undefined, reminded: () => undefined, decided: () => undefined,
  } });
  listen(false);
  return {
    f, events, asked, hangs: listen, restart: () => { f.restart(); listen(false); },
    async begin(raw) { return (await f.service.runManual(ORG, (await f.service.create(ORG, OWNER, raw)).id, OWNER, {})).id; },
  };
}
/** The server stops while it says that the run began; another one is there `seconds` later. */
async function stoppedWhileTelling(t: Told, raw: Json, seconds: number): Promise<string> {
  t.hangs(true);
  const id = await t.begin(raw);
  void t.f.settle();
  await Bun.sleep(50);
  expect(t.events).toEqual([]);
  t.restart();
  t.f.clock.now += seconds * 1_000;
  return id;
}
const pausedAndResumed = async (t: Told, id: string): Promise<void> => {
  await t.f.service.pauseRun(ORG, id, OWNER, (await t.f.run(id)).revision);
  await t.f.service.resumeRun(ORG, id, OWNER, (await t.f.run(id)).revision);
  await t.f.settle();
};
const minutes = async (t: Told, count: number): Promise<void> => {
  for (let i = 0; i < count; i++) { t.f.clock.now += 61_000; await t.f.sweep(); await t.f.settle(); }
};

describe("the start of a run, told once", () => {
  it("[TC-PDAUTO-558] is not told again when a person's change takes out the step it began with, nor of a run an older server began", async () => {
    for (const older of [false, true]) {
      const t = await told();
      t.f.lost.job = FLOW_STEP_JOB;
      const id = await t.begin(one());
      await t.f.settle();
      expect(t.events).toEqual(["running"]);
      if (older) await t.f.db.getRepository(WorkflowRun).update({ id }, { startDueAt: null, startToldAt: null });
      t.f.lost.job = null;
      await t.f.service.pauseRun(ORG, id, OWNER, (await t.f.run(id)).revision);
      const { id: _id, ...node } = command("before");
      await t.f.service.editRun(ORG, id, OWNER, { revision: (await t.f.run(id)).revision, action: "insert", nodeId: "act", position: "before", node } as never);
      await t.f.service.resumeRun(ORG, id, OWNER, (await t.f.run(id)).revision);
      await t.f.settle();
      await minutes(t, 2);
      expect((await t.f.run(id)).status).toBe("succeeded");
      expect({ older, events: t.events }).toEqual({ older, events: ["running", "succeeded"] });
    }
  });

  it("[TC-PDAUTO-564] is told by the next server when the one that started it after an approval stopped", async () => {
    const t = await told();
    const id = await t.begin(one({ requireStartApproval: true }));
    await t.f.settle();
    expect(t.events).toEqual([]);
    t.hangs(true);
    await t.f.service.decide(ORG, (await t.f.steps(id)).get("start")!.id, OWNER, "approve");
    void t.f.settle();
    await Bun.sleep(50);
    t.restart();
    await minutes(t, 3);
    expect((await t.f.run(id)).status).toBe("succeeded");
    expect(t.events).toEqual(["running", "succeeded"]);
  });

  it("[TC-PDAUTO-564] is told once when something else woke the step before the sweep did, soon after or later", async () => {
    const later = await told();
    await pausedAndResumed(later, await stoppedWhileTelling(later, one(), 20));
    expect(later.events).toEqual(["running", "succeeded"]);
    // So soon that the server before it may still be telling it: the sweep makes up for it.
    const soon = await told();
    await pausedAndResumed(soon, await stoppedWhileTelling(soon, one(), 0));
    expect(soon.events).toEqual(["succeeded"]);
    for (const t of [later, soon]) await minutes(t, 3);
    expect([later.events, soon.events]).toEqual([["running", "succeeded"], ["succeeded", "running"]]);
  });

  it("[TC-PDAUTO-564] is told once by two sweeps that overlap", async () => {
    const t = await told();
    await stoppedWhileTelling(t, one(), 61);
    await Promise.all([t.f.engine.sweep(), t.f.engine.sweep()]);
    await t.f.settle();
    expect(t.events).toEqual(["running", "succeeded"]);
  });

  it("[TC-PDAUTO-564] holds the first step up for a moment only when the port hangs, and is handed to it once", async () => {
    const t = await told({ noticeWaitMs: 20 });
    t.hangs(true);
    const id = await t.begin(one());
    await t.f.settle();
    expect((await t.f.run(id)).status).toBe("succeeded");
    await minutes(t, 2);
    expect(t.asked).toEqual(["running", "succeeded"]);
  });

  it("[TC-PDAUTO-564] a SQLite database from before gets the two times with its runs in place, and tells none of them again", async () => {
    const t = await told();
    t.f.lost.job = FLOW_STEP_JOB;
    const id = await t.begin(one());
    await t.f.settle();
    expect(t.events).toEqual(["running"]);
    const runner = t.f.db.createQueryRunner();
    try {
      await new AddRunStartNotice1797401300000().down(runner);
      const columns = async (): Promise<string[]> => (await runner.query(`PRAGMA table_info("workflow_runs")`) as Array<{ name: string }>).map(({ name }) => name).filter((name) => name.startsWith("start"));
      expect(await columns()).not.toContain("startDueAt");
      // A desktop's schema is brought up to what the entities say (`desktop-migrate.ts`).
      await t.f.db.synchronize();
      expect(await columns()).toEqual(expect.arrayContaining(["startDueAt", "startToldAt"]));
      expect(await runner.query(`SELECT name FROM sqlite_master WHERE name = 'IDX_workflow_runs_start_untold'`)).toHaveLength(1);
    } finally {
      await runner.release();
    }
    expect(await t.f.run(id)).toMatchObject({ status: "running", startDueAt: null, startToldAt: null });
    t.f.lost.job = null;
    await minutes(t, 2);
    expect(t.events).toEqual(["running", "succeeded"]);
  });
});
