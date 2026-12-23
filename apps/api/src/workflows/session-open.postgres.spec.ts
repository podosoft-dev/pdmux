import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { APP_ENTITIES } from "../database/entities";
import { flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import { alive, live, openFleet, stopOpenFleets } from "./open-session.fixture";
import { expireRuns } from "./issue-retention";
import { noOpenedSession } from "./session-close";
import { rememberOpened } from "./session-open";
import { WorkflowRun } from "./workflow.entity";

/**
 * The places of the sessions runs open, on a real PostgreSQL, where two servers write at the same moment and SQLite takes turns. Runs
 * when `PDMUX_TEST_POSTGRES_URL` names a server; it makes a database of its own and drops it after.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const NAME = `pdmux_open_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const OPEN_ASK: Json = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }, { id: "no", label: "No" }] } };
let admin: DataSource | null = null;
let db: DataSource | null = null;

beforeAll(async () => {
  if (!SERVER) return;
  admin = new DataSource({ type: "postgres", url: SERVER });
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${NAME}"`);
  const url = new URL(SERVER);
  url.pathname = `/${NAME}`;
  db = new DataSource({ type: "postgres", url: url.toString(), entities: [...APP_ENTITIES], synchronize: true, extra: { max: 20 } });
  await db.initialize();
}, 60_000);

afterEach(stopOpenFleets);

afterAll(async () => {
  await db?.destroy();
  await admin?.query(`DROP DATABASE IF EXISTS "${NAME}"`);
  await admin?.destroy();
});

describe.skipIf(!SERVER)("[TC-PDAUTO-798] old runs on PostgreSQL", () => {
  it("[TC-PDAUTO-798] one whose session is remembered is kept, and goes with the next sweep after that", async () => {
    const at = await openFleet({}, db!);
    const { id: workflowId } = await at.f.service.create(ORG, OWNER, flow([OPEN_ASK], [["start", "ask"]]));
    const [kept, old] = [await at.run(await at.start(workflowId)), await at.run(await at.start(workflowId))];
    const slots = new AutomationSlots(db!, db!.getRepository(AutomationSlot), () => at.f.clock.now);
    const row = { stepId: randomUUID(), hostId: randomUUID(), name: "flow-kept", sessionKey: null };
    await rememberOpened(slots, kept, row, at.f.clock.now);
    const runs = db!.getRepository(WorkflowRun);
    const expire = async (): Promise<string[]> => {
      await expireRuns(runs, { workflowId, id: noOpenedSession() }, at.f.clock.now);
      return (await runs.findBy({ workflowId })).map(({ id }) => id);
    };
    expect(old.id).not.toBe(kept.id);
    expect(await expire()).toEqual([kept.id]);
    await db!.getRepository(AutomationSlot).delete({ runId: kept.id });
    expect(await expire()).toEqual([]);
  });
});

describe.skipIf(!SERVER)("[TC-PDAUTO-781] the places on PostgreSQL", () => {
  it("[TC-PDAUTO-781] runs that open and take sessions at the same moment never go over the limit together", async () => {
    const at = await openFleet({}, db!);
    const host = at.add(randomUUID());
    for (let n = 0; n < 4; n++) host.live.push(live(`w${n}`, { id: `key-${n}` }));
    await at.beat(host);
    const { id: workflowId } = await at.f.service.create(ORG, OWNER, flow([OPEN_ASK], [["start", "ask"]]));
    const runs: WorkflowRun[] = [];
    for (let n = 0; n < 8; n++) runs.push(await at.run(await at.start(workflowId)));
    // As in two servers: each counts by itself, over the same tables.
    const servers = [1, 2].map(() => new AutomationSlots(db!, db!.getRepository(AutomationSlot), () => at.f.clock.now));
    for (let round = 0; round < 6; round++) {
      const limit = { workflowId, maxPerHost: 3 };
      const answers = await Promise.allSettled(runs.map((run, n) => n < 4
        ? rememberOpened(servers[n % 2]!, run, { stepId: randomUUID(), hostId: host.id, name: `flow-${round}-${n}`, sessionKey: null }, at.f.clock.now, limit)
        : at.dispatches.lease(ORG, host.id, { backend: "native", sessionKey: `key-${n - 4}` }, { id: "owner", name: "Owner", via: "flow" }, 60_000, run.id, limit)));
      const refused = answers.flatMap((answer) => (answer.status === "rejected" ? [(answer.reason as { code?: string }).code] : []));
      expect(refused).toEqual(Array(5).fill("SESSION_HOST_LIMIT"));
      expect((await servers[0]!.fullPickHosts(limit)).size).toBe(1);
      await db!.getRepository(AutomationSlot).delete({ hostId: host.id });
    }
    // An owner has so many runs open at once.
    for (const { id } of runs) await at.f.engine.cancel(await at.run(id), { id: "owner", name: "Owner" });
  }, 30_000);

  it("[TC-PDAUTO-781] a session left behind keeps its place until it is gone", async () => {
    const at = await openFleet({}, db!);
    const host = at.add(randomUUID());
    await at.beat(host);
    at.f.answers.set("bad", { exitCode: 1 });
    const workflow = await at.save({ maxPerHost: 1, hostIds: [host.id] }, { nodes: [OPEN_ASK, { id: "bad", type: "host.exec", config: { command: "bad", session: "pick" } }], edges: [["pick", "ask"], ["ask", "bad", "no"]] });
    const run = await at.start(workflow);
    Object.assign(alive(host)[0]!, { state: "idle", profile: "claude" });
    await at.beat(host);
    await at.answer(run, "no");
    const next = await at.start(workflow);
    await at.sweep();
    expect([(await at.run(run)).status, (await at.pick(run)).output?.sessionEnd, (await at.pick(next)).status, (await at.pick(next)).output?.skipped]).toMatchObject(["failed", "kept: in-use", "waiting", [{ reason: "sessions-left" }]]);
    Object.assign(alive(host)[0]!, { state: "shell", profile: undefined });
    await at.beat(host);
    await at.sweep();
    await at.beat(host);
    await at.beat(host);
    expect([(await at.pick(run)).output?.sessionEnd, (await at.pick(next)).status, at.ended.length]).toEqual(["ended", "succeeded", 1]);
    host.live.push(live("w1", { id: "key-w1" }));
    await at.beat(host);
    await at.send(host, "key-w1", "web");
    expect((await at.dispatches.inputSince(ORG, host.id, { backend: "native", sessionKey: "key-w1" }, at.f.clock.now - 60_000)).map(({ via }) => via)).toEqual(["web"]);
  }, 30_000);
});
