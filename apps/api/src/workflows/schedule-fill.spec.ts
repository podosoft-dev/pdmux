import { afterEach, describe, expect, it } from "bun:test";

import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { DrainSwitch } from "./drain-switch";
import { cleanEngineRuns, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { alive, hostId, openFleet, stopOpenFleets } from "./open-session.fixture";
import { fleet, type Fleet } from "./pick-fleet.fixture";
import { fire, FIND, HOLD, issues, PICK, said, scheduled } from "./schedule-fill.fixture";
import { FLOW_START_JOB, type EngineDependencies } from "./workflow-engine";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const SESSIONS = ["w1", "w2", "w3", "w4", "w5"];
/** A host with `sessions` free sessions, and a tracker with `count` issues. */
async function server(count: number, sessions = SESSIONS, extra: Partial<EngineDependencies> = {}): Promise<Fleet & { github: ReturnType<typeof issues>["github"] }> {
  const { github, http } = issues(count);
  return Object.assign(await fleet({ h1: sessions }, { ...http, ...extra }), { github });
}
const save = async (f: EngineRun, raw: Json): Promise<string> => (await f.service.create(ORG, OWNER, raw)).id;
const answer = async (f: EngineRun, run: WorkflowRun): Promise<void> => {
  await f.engine.decide((await f.steps(run.id)).get("ask")!, "ok", { id: "owner", name: "Owner" });
  await f.settle();
};
const WORK = [FIND, PICK, HOLD];

describe("[TC-PDAUTO-770] one firing goes on while there is an issue and a place", () => {
  it("[TC-PDAUTO-770] makes three runs that work and one that finds nothing, of three issues and five sessions", async () => {
    const { f } = await server(3);
    const id = await save(f, scheduled(WORK, { fill: true }));
    const minute = await fire(f, id);
    const runs = await f.runsOf(id);
    expect(said(runs)).toEqual(["1 running", "2 running", "3 running", "- succeeded"]);
    expect(runs.map((run) => run.deliveryId).sort()).toEqual([`schedule:${minute}`, `schedule:${minute}:2`, `schedule:${minute}:3`, `schedule:${minute}:4`]);
    expect(runs.every((run) => run.trigger === "schedule" && run.triggerData?.firedAt === minute && run.startedById === null)).toBe(true);
  });

  it("[TC-PDAUTO-770] goes on once the issue is taken where nothing picks a session", async () => {
    const { f } = await server(2);
    const id = await save(f, scheduled([FIND, HOLD], { fill: true }));
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 running", "2 running", "- succeeded"]);
  });

  it("[TC-PDAUTO-770] goes on once the issue is taken where the session came first", async () => {
    const { f } = await server(2);
    const id = await save(f, scheduled([PICK, FIND, HOLD], { fill: true }));
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 running", "2 running", "- succeeded"]);
  });

  it("[TC-PDAUTO-770] stops at the run that gets no session, and goes on when it gets one", async () => {
    const { f, beat } = await server(5, ["w1", "w2"]);
    const id = await save(f, scheduled(WORK, { fill: true }));
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 running", "2 running", "3 running"]);
    await answer(f, (await f.runsOf(id)).find((run) => run.subjectKey === "acme/app#1")!);
    await beat("h1");
    expect(said(await f.runsOf(id))).toEqual(["1 succeeded", "2 running", "3 running", "4 running"]);
  });

  it("[TC-PDAUTO-770] ends when its runs end at once and the tracker still lists their issues", async () => {
    const { f } = await server(2);
    const id = await save(f, scheduled([FIND, PICK], { fill: true }));
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 succeeded", "2 succeeded", "- succeeded"]);
    const last = (await f.runsOf(id)).find((run) => run.subjectKey === null)!;
    expect((await f.steps(last.id)).get("find")!.output).toMatchObject({ found: false, skipped: { total: 2, reasons: { cooldown: 2 } } });
    // The next firing is a new one: what it may take again is for the find's own settings to say.
    await fire(f, id);
    expect(said(await f.runsOf(id)).slice(3)).toEqual(["1 succeeded", "2 succeeded", "- succeeded"]);
  });

  it("[TC-PDAUTO-770] ends after a run that got an issue of the firing again through a find that passes nothing over", async () => {
    const { f } = await server(1);
    const plain = { ...FIND, config: { connection: "tracker", project: "acme/app" } };
    const never = { id: "other", type: "issue.find", config: FIND.config };
    const raw = scheduled([plain, PICK], { fill: true }) as { nodes: Json[]; edges: Json[] };
    raw.nodes.push({ ...never, position: { x: 0, y: 0 } });
    raw.edges.push({ id: "none", from: "find", to: "other", when: "none" });
    const id = await save(f, raw);
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 succeeded", "1 succeeded"]);
  });

  it("[TC-PDAUTO-770] opens one session for each issue, not one after another for the same", async () => {
    const { http } = issues(1);
    const h = await openFleet(http);
    const host = h.add(hostId(1));
    await h.beat(host);
    const id = await save(h.f, scheduled([FIND, { ...PICK, config: { want: "shell", open: true, maxPerHost: 5 } }], { fill: true }));
    await fire(h.f, id, h.settle);
    for (let minute = 0; minute < 8; minute++) {
      await h.beat(host);
      await h.sweep();
    }
    expect(said(await h.f.runsOf(id))).toEqual(["1 succeeded", "- succeeded"]);
    expect(h.asked).toHaveLength(1);
    expect(h.ended).toHaveLength(1);
    expect(alive(host)).toEqual([]);
  });
});

describe("[TC-PDAUTO-771] a firing stops at a limit", () => {
  it("[TC-PDAUTO-771] makes no run past maxRuns, and none that waits", async () => {
    const { f } = await server(5);
    const id = await save(f, scheduled(WORK, { fill: true, maxRuns: 2 }));
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 running", "2 running"]);
    await answer(f, (await f.runsOf(id))[0]!);
    // A place is free again, and it is the next firing that takes it.
    expect(await f.runsOf(id)).toHaveLength(2);
    await fire(f, id);
    expect(said(await f.runsOf(id)).filter((one) => one.endsWith("running"))).toHaveLength(2);
    expect(await f.runsOf(id)).toHaveLength(3);
  });

  it("[TC-PDAUTO-771] makes no more than maxRuns runs in one firing, also when each ends at once", async () => {
    const { f } = await server(9);
    const id = await save(f, scheduled([FIND, PICK], { fill: true, maxRuns: 3 }));
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 succeeded", "2 succeeded", "3 succeeded"]);
  });

  it("[TC-PDAUTO-771] stops at the owner's limit, counting the runs of the owner's other workflows and those that wait", async () => {
    const { f } = await server(5, SESSIONS, { settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, workflowRunsPerOwner: 3 }) } as EngineDependencies["settings"] });
    const other = await save(f, scheduled([HOLD], { maxRuns: 1 }));
    await fire(f, other);
    const id = await save(f, scheduled(WORK, { fill: true }));
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 running", "2 running"]);

    // The other workflow has one that goes and one that waits behind it, so there is one place left of the three.
    for (const run of await f.runsOf(id)) await answer(f, run);
    const waits = await f.service.runManual(ORG, other, OWNER, {});
    await f.settle();
    expect((await f.run(waits.id)).status).toBe("queued");
    await fire(f, id);
    expect((await f.runsOf(id)).filter((run) => run.status === "running")).toHaveLength(1);

    // Turned off, that workflow keeps its waiting run back: it is in nobody's way.
    for (const run of await f.runsOf(id)) if (run.status === "running") await answer(f, run);
    f.clock.now += 1_000;
    await f.service.setEnabled(ORG, other, OWNER, false);
    await fire(f, id);
    expect((await f.runsOf(id)).filter((run) => run.status === "running")).toHaveLength(2);
    expect((await f.run(waits.id)).status).toBe("queued");
  });
});

describe("[TC-PDAUTO-771] a place that comes free later", () => {
  it("[TC-PDAUTO-771] is the next firing's: a second pick of the run that found none starts nothing", async () => {
    let workflowRunsPerOwner = 1;
    const { f } = await server(3, SESSIONS, { settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, workflowRunsPerOwner }) } as EngineDependencies["settings"] });
    const id = await save(f, scheduled([...WORK, { ...PICK, id: "more" }], { fill: true }));
    await fire(f, id);
    workflowRunsPerOwner = 5;
    const [run] = await f.runsOf(id);
    await answer(f, run!);
    expect((await f.steps(run!.id)).get("more")!.status).toBe("succeeded");
    expect(await f.runsOf(id)).toHaveLength(1);
  });
});

describe("[TC-PDAUTO-771] what is left when every run fails, firing after firing", () => {
  /** Fails right after its session: the connection is not there. */
  const BAD = { id: "bad", type: "http.request", config: { connection: "nobody", method: "GET", path: "/" } };
  const tries = (skip: Json): Json => ({ ...FIND, config: { ...FIND.config, skip: { held: "workflow", ...skip } } });

  it("[TC-PDAUTO-771] five firings make maxRuns failed runs each, and leave no place and no session taken", async () => {
    const { f } = await server(3);
    const id = await save(f, scheduled([FIND, PICK, BAD], { fill: true, maxRuns: 2 }));
    for (let n = 0; n < 5; n++) {
      await fire(f, id);
      expect(said(await f.runsOf(id)).slice(-2)).toEqual(["1 failed", "2 failed"]);
      expect(await f.runsOf(id)).toHaveLength(2 * (n + 1));
    }
    const mine = await save(f, scheduled([PICK, HOLD]));
    const { id: run } = await f.service.runManual(ORG, mine, OWNER, {});
    await f.settle();
    expect((await f.steps(run)).get("pick")!.status).toBe("succeeded");
  });

  it("[TC-PDAUTO-771] with maxAttempts the failing issues are given up, and a firing then makes one run that finds nothing", async () => {
    const { f } = await server(2);
    const id = await save(f, scheduled([tries({ maxAttempts: 2 }), PICK, BAD], { fill: true }));
    const made: number[] = [];
    for (let n = 0; n < 5; n++) {
      const before = (await f.runsOf(id)).length;
      await fire(f, id);
      made.push((await f.runsOf(id)).length - before);
    }
    expect(made).toEqual([3, 3, 1, 1, 1]);
    expect((await f.runsOf(id)).filter((run) => run.status === "failed")).toHaveLength(4);
  });

  it("[TC-PDAUTO-771] five firings open maxRuns sessions each at most, and end the empty ones", async () => {
    const h = await openFleet(issues(3).http);
    const host = h.add(hostId(1));
    await h.beat(host);
    const id = await save(h.f, scheduled([FIND, { ...PICK, config: { want: "shell", open: true, maxPerHost: 5 } }, BAD], { fill: true, maxRuns: 2 }));
    for (let n = 1; n <= 5; n++) {
      await fire(h.f, id, h.settle);
      for (let report = 0; report < 4; report++) {
        await h.beat(host);
        await h.sweep();
      }
      expect([(await h.f.runsOf(id)).filter((run) => run.status === "failed").length, h.asked.length, alive(host).length]).toEqual([2 * n, 2 * n, 0]);
    }
  });

  it("[TC-PDAUTO-771] runs that wait for a person keep their places: five firings make no more, and that person's own run waits at the owner's limit", async () => {
    const { f } = await server(9, ["w1", "w2", "w3", "w4", "w5", "w6", "w7"]);
    const id = await save(f, scheduled(WORK, { fill: true, maxRuns: 5 }));
    for (let n = 0; n < 5; n++) await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual([1, 2, 3, 4, 5].map((number) => `${number} running`));
    const { id: mine } = await f.service.runManual(ORG, await save(f, scheduled([HOLD])), OWNER, {});
    await f.settle();
    expect((await f.run(mine)).status).toBe("queued");
  });
});

describe("[TC-PDAUTO-772] no turn of a firing is made twice", () => {
  /** The pick is done again, as after a server that stopped before it wrote down that it had succeeded. */
  async function again(f: EngineRun, runId: string): Promise<void> {
    const steps = f.db.getRepository(WorkflowStep);
    const pick = (await f.steps(runId)).get("pick")!;
    await steps.delete({ runId, nodeId: "ask" });
    await steps.update({ id: pick.id }, { status: "queued", output: null, finishedAt: null });
    await f.engine.step({ stepId: pick.id });
    await f.settle();
    expect((await f.steps(runId)).get("pick")!.status).toBe("succeeded");
  }

  it("[TC-PDAUTO-772] when the step before it is done again, by this server or the next", async () => {
    const { f } = await server(2, ["w1", "w2", "w3", "w4", "w5", "w6", "w7"]);
    const id = await save(f, scheduled(WORK, { fill: true }));
    await fire(f, id);
    const before = (await f.runsOf(id)).map((run) => run.id).sort();
    expect(before).toHaveLength(3);
    const first = (await f.runsOf(id)).find((run) => run.subjectKey === "acme/app#1")!;
    await again(f, first.id);
    f.restart();
    await again(f, first.id);
    expect((await f.runsOf(id)).map((run) => run.id).sort()).toEqual(before);
  });

  it("[TC-PDAUTO-772] when the server stops right after it recorded the run", async () => {
    const { f } = await server(2);
    const id = await save(f, scheduled(WORK, { fill: true }));
    f.clock.now += 600_000;
    await f.engine.start({ workflowId: id, scheduled: true });
    // The first run is in the queue already; from here on no start is written down.
    f.lost.job = FLOW_START_JOB;
    await f.settle();
    expect(said(await f.runsOf(id))).toEqual(["1 running", "- queued"]);
    f.lost.job = null;
    f.restart();
    f.clock.now += 60_001;
    await f.sweep();
    await f.settle();
    expect(said(await f.runsOf(id))).toEqual(["1 running", "2 running", "- succeeded"]);
  });

  it("[TC-PDAUTO-772] when the schedule fires twice in its minute", async () => {
    const { f } = await server(1);
    const id = await save(f, scheduled(WORK, { fill: true }));
    await fire(f, id);
    await f.engine.start({ workflowId: id, scheduled: true });
    await f.settle();
    expect(said(await f.runsOf(id))).toEqual(["1 running", "- succeeded"]);
  });
});

describe("[TC-PDAUTO-774] what starts no other run", () => {
  it("[TC-PDAUTO-774] a run a person started, a dry run and a continued one", async () => {
    const { f } = await server(4);
    const id = await save(f, scheduled(WORK, { fill: true }));
    for (const dryRun of [false, true]) {
      await f.service.runManual(ORG, id, OWNER, {}, { dryRun });
      await f.settle();
    }
    const [mine] = await f.runsOf(id);
    expect(mine!.subjectKey).toBe("acme/app#1");
    await f.service.cancelRun(ORG, mine!.id, OWNER);
    await f.settle();
    await f.service.continueRun(ORG, mine!.id, OWNER, { nodeId: "pick", confirm: true });
    await f.settle();
    expect((await f.runsOf(id)).map((run) => run.trigger).sort()).toEqual(["continue", "manual", "manual"]);
  });

  /** The firing's first run waits for a session while `change` happens; then it gets one. */
  async function meanwhile(change: (f: EngineRun, id: string, drain: DrainSwitch) => Promise<unknown>, fill = true): Promise<string[]> {
    let drain: DrainSwitch | null = null;
    const { f, beat, views } = await server(3, SESSIONS, { drain: { read: () => drain!.read() } });
    await f.db.query(`CREATE TABLE "app_setting" ("key" text NOT NULL PRIMARY KEY, "value" text NOT NULL, "updatedAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    drain = new DrainSwitch(f.db.manager, () => f.clock.now);
    views.h1 = { online: false };
    const id = await save(f, scheduled(WORK, { fill }));
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 running"]);
    await change(f, id, drain);
    views.h1 = { online: true };
    await beat("h1");
    const [first] = await f.runsOf(id);
    expect((await f.steps(first!.id)).get("pick")!.status).toBe("succeeded");
    return said(await f.runsOf(id));
  }

  it("[TC-PDAUTO-774] a workflow that was turned off since", async () => {
    expect(await meanwhile((f, id) => f.service.setEnabled(ORG, id, OWNER, false))).toEqual(["1 running"]);
  });

  it("[TC-PDAUTO-774] one whose switch was turned off since, or that no schedule starts any more", async () => {
    expect(await meanwhile((f, id) => f.service.update(ORG, id, OWNER, scheduled(WORK, { fill: false })))).toEqual(["1 running"]);
    expect(await meanwhile((f, id) => f.service.update(ORG, id, OWNER, scheduled(WORK, { nodes: (scheduled(WORK).nodes as Json[]).map((node) => (node.id === "start" ? { ...node, type: "trigger.manual", config: {} } : node)) })))).toEqual(["1 running"]);
  });

  it("[TC-PDAUTO-774] a run from before the switch was turned on", async () => {
    expect(await meanwhile((f, id) => f.service.update(ORG, id, OWNER, scheduled(WORK, { fill: true })), false)).toEqual(["1 running"]);
  });

  it("[TC-PDAUTO-774] a server that is being drained", async () => {
    expect(await meanwhile((_f, _id, drain) => drain.turn(true, "Dana"))).toEqual(["1 running"]);
  });

  it("[TC-PDAUTO-774] and with none of these the firing goes on", async () => {
    expect(await meanwhile(async () => undefined)).toEqual(["1 running", "2 running", "3 running", "- succeeded"]);
  });
});

describe("[TC-PDAUTO-778] a schedule that does not ask for it", () => {
  it.each([[undefined], [false]])("[TC-PDAUTO-778] starts one run each time it fires (fill: %p)", async (fill) => {
    const { f } = await server(5);
    const id = await save(f, scheduled(WORK, fill === undefined ? {} : { fill }));
    const minutes = [await fire(f, id), await fire(f, id)];
    const runs = await f.runsOf(id);
    expect(said(runs)).toEqual(["1 running", "2 running"]);
    expect(runs.map((run) => run.deliveryId)).toEqual(minutes.map((minute) => `schedule:${minute}`));
  });

  it("[TC-PDAUTO-778] takes the same issue again each time, as its find says", async () => {
    const { f } = await server(1);
    const id = await save(f, scheduled([FIND, PICK]));
    await fire(f, id);
    await fire(f, id);
    expect(said(await f.runsOf(id))).toEqual(["1 succeeded", "1 succeeded"]);
  });
});

describe("[TC-PDAUTO-773] a definition whose firing could not stop", () => {
  it("[TC-PDAUTO-773] is refused by the server, new and changed", async () => {
    const { f } = await server(0);
    const loose = scheduled(WORK, { fill: true, concurrency: undefined });
    const codes = async (saving: Promise<unknown>): Promise<unknown> => saving.then(() => null, (error: { details?: { issues?: Array<{ code: string }> } | Array<{ code: string }> }) => (Array.isArray(error.details) ? error.details : error.details?.issues)?.map(({ code }) => code));
    expect(await codes(f.service.create(ORG, OWNER, loose))).toEqual(["SCHEDULE_FILL_NEEDS_LIMIT"]);
    const id = await save(f, scheduled(WORK, { fill: true }));
    expect(await codes(f.service.update(ORG, id, OWNER, scheduled([PICK, HOLD], { fill: true })))).toEqual(["SCHEDULE_FILL_NEEDS_FIND"]);
  });
});
