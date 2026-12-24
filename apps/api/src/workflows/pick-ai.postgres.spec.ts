import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { restAi, restingAis } from "../automation/ai-rest";
import { APP_ENTITIES } from "../database/entities";
import { AddWorkflowAis1797402300000 } from "../migrations/1797402300000-AddWorkflowAis";
import { ORG } from "./engine-run.fixture";
import { live, MINUTE, stopOpenFleets } from "./open-session.fixture";
import { aiFleet } from "./pick-ai.fixture";

/**
 * The places of an AI on a real PostgreSQL, where two servers count at the same moment and SQLite takes turns. Runs when
 * `PDMUX_TEST_POSTGRES_URL` names a server; it makes a database of its own and drops it after.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const NAME = `pdmux_ais_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
let admin: DataSource | null = null;
let db: DataSource | null = null;

beforeAll(async () => {
  if (!SERVER) return;
  admin = new DataSource({ type: "postgres", url: SERVER });
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${NAME}"`);
  const url = new URL(SERVER);
  url.pathname = `/${NAME}`;
  db = new DataSource({ type: "postgres", url: url.toString(), entities: [...APP_ENTITIES], synchronize: true, extra: { max: 30 } });
  await db.initialize();
}, 60_000);

afterEach(async () => {
  stopOpenFleets();
  await db?.createQueryBuilder().delete().from(AutomationSlot).execute();
});

afterAll(async () => {
  await db?.destroy();
  await admin?.query(`DROP DATABASE IF EXISTS "${NAME}"`);
  await admin?.destroy();
});

const servers = (now: () => number): AutomationSlots[] => [1, 2].map(() => new AutomationSlots(db!, db!.getRepository(AutomationSlot), now));

describe.skipIf(!SERVER)("[TC-PDAUTO-811] the places of an AI on PostgreSQL", () => {
  it("[TC-PDAUTO-811] sessions of many hosts that ask at the same moment never go over the number, and none waits for another for ever", async () => {
    const now = Date.now();
    const [one, two] = servers(() => now);
    const [ai, other] = [randomUUID(), randomUUID()];
    for (let round = 0; round < 10; round++) {
      // Half of them share one account and one host's limit, and every third is for another AI: the locks and rows two claims can meet on.
      const answers = await Promise.allSettled(Array.from({ length: 24 }, async (_, n) => {
        const holder = { organizationId: ORG, hostId: randomUUID(), holderId: randomUUID(), expiresAt: new Date(now + MINUTE) };
        const claims = [{ ...holder, resource: `lease:${round}/${n}`, kind: "lease" as const }, ...(n % 4 === 0 ? [{ ...holder, resource: `account:${round}`, kind: "flow" as const }] : [])];
        return (n % 2 ? one! : two!).claim(claims, n % 2 ? { workflowId: randomUUID(), maxPerHost: 1 } : undefined, { aiId: n % 3 ? ai : other, max: 3 });
      }));
      const refused = answers.flatMap((answer) => (answer.status === "rejected" ? [(answer.reason as { code?: string }).code] : []));
      expect(new Set(refused)).toEqual(new Set(["AI_BUSY"]));
      expect([(await one!.beginning(`ai:${ai}#`)).length, (await one!.beginning(`ai:${other}#`)).length]).toEqual([3, 3]);
      // A claim that was refused left nothing.
      const taken = answers.filter((answer) => answer.status === "fulfilled" && answer.value).length;
      expect([taken, (await one!.beginning("lease:")).length]).toEqual([6, 6]);
      await db!.createQueryBuilder().delete().from(AutomationSlot).execute();
    }
  }, 60_000);

  it("[TC-PDAUTO-828] the steps of one run share a place, however many ask at the same moment, and no other run gets in", async () => {
    const now = Date.now();
    const [one, two] = servers(() => now);
    for (let round = 0; round < 10; round++) {
      const [aiId, ...runs] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const asks = Array.from({ length: 18 }, (_, n) => ({ runId: runs[n % 3]!, holderId: randomUUID() }));
      const got = await Promise.all(asks.map(({ runId, holderId }, n) => (n % 2 ? one! : two!).claimAi({ aiId: aiId!, max: 2 }, { organizationId: ORG, hostId: randomUUID(), holderId, runId, expiresAt: new Date(now + MINUTE) })));
      const users = new Set(asks.filter((_, n) => got[n]).map(({ runId }) => runId));
      expect([users.size, got.filter(Boolean).length, (await one!.beginning(`ai:${aiId}#`)).length]).toEqual([2, 12, 12]);
      // The place is free with the last of them, and not before.
      const mine = asks.filter((ask, n) => got[n] && ask.runId === [...users][0]);
      const next = () => two!.claimAi({ aiId: aiId!, max: 2 }, { organizationId: ORG, hostId: randomUUID(), holderId: randomUUID(), runId: randomUUID(), expiresAt: new Date(now + MINUTE) });
      for (const [n, { holderId }] of mine.entries()) {
        expect(await next()).toBe(false);
        await one!.release(holderId);
        if (n === mine.length - 1) expect(await next()).toBe(true);
      }
    }
  }, 60_000);

  it("[TC-PDAUTO-811] a place kept while a session is opened becomes the lease's own, also while others ask for it", async () => {
    const now = Date.now();
    const [one, two] = servers(() => now);
    for (let round = 0; round < 10; round++) {
      const ai = randomUUID();
      const claim = (resource: string, holderId: string = randomUUID()) => ({ resource, organizationId: ORG, hostId: randomUUID(), kind: "flow" as const, holderId, expiresAt: new Date(now + MINUTE) });
      const opening = randomUUID();
      await one!.claim([claim(`opening:${round}`, opening)], undefined, { aiId: ai, max: 1 });
      const mine = claim(`lease:${round}`);
      const [own, ...others] = await Promise.allSettled([one!.claim([mine], undefined, { aiId: ai, max: 1, instead: opening }), ...Array.from({ length: 6 }, (_, n) => two!.claim([claim(`lease:${round}/${n}`)], undefined, { aiId: ai, max: 1 }))]);
      expect(own).toEqual({ status: "fulfilled", value: true });
      expect(others.every(({ status }) => status === "rejected")).toBe(true);
      expect((await one!.beginning(`ai:${ai}#`)).map(({ holderId }) => holderId)).toEqual([mine.holderId]);
    }
  }, 60_000);

  it("[TC-PDAUTO-811] runs over the real tables share the places, and go on as they come free", async () => {
    const at = await aiFleet(db!);
    const hosts = [await at.host(`${randomUUID().slice(0, -1)}a`, 4), await at.host(`${randomUUID().slice(0, -1)}b`, 4)];
    const id = await at.ai("one", { program: "claude", maxConcurrent: 2 });
    const workflow = await at.flow("one");
    const runs = [] as string[];
    for (let n = 0; n < 5; n++) runs.push(await at.start(workflow));
    // A query takes longer here than `settle` waits for one.
    const until = async (done: () => Promise<boolean>): Promise<void> => {
      for (let tries = 0; tries < 25; tries++) {
        if (await done()) return;
        await at.sweep();
        for (const host of hosts) await at.beat(host, 1_000);
      }
      throw new Error("Never came");
    };
    await until(async () => (await Promise.all(runs.map((run) => at.pick(run)))).every((step) => step?.output));
    const held = async () => (await Promise.all(runs.map((run) => at.pick(run)))).filter(({ status }) => status === "succeeded").length;
    expect([await held(), await at.slots("ai:")]).toEqual([2, [`ai:${id}#0`, `ai:${id}#1`]]);
    await until(async () => { await at.answered(); return (await Promise.all(runs.map((run) => at.step(run, "ask")))).filter((step) => step?.status === "waiting").length === 2; });
    for (const run of runs) if ((await at.step(run, "ask"))?.status === "waiting") await at.answer(run);
    for (const host of hosts) host.live.push(live("more"));
    await until(async () => (await held()) === 4);
    expect((await at.slots("ai:")).length).toBe(2);
  }, 60_000);
});

describe.skipIf(!SERVER)("[TC-PDAUTO-815] resting on PostgreSQL", () => {
  it("[TC-PDAUTO-815] failures of one moment leave one row for each host", async () => {
    const now = Date.now();
    const [one, two] = servers(() => now);
    const [aiId, runId, a, b] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await Promise.all(Array.from({ length: 12 }, (_, n) => restAi(n % 2 ? one! : two!, { aiId, organizationId: ORG, hostId: n % 3 ? a : b, runId, why: "start-failed" }, now)));
    expect((await one!.beginning("ai-rest:")).length).toBe(2);
    expect((await restingAis(one!, ORG)).get(aiId)?.map(({ hostId }) => hostId).sort()).toEqual([a, b].sort());
  });
});

describe.skipIf(!SERVER)("[TC-PDAUTO-727] the table of the AIs", () => {
  it("[TC-PDAUTO-727] is what its migration makes, which goes back too", async () => {
    const columns = () => db!.query(`SELECT column_name, data_type, character_maximum_length, is_nullable FROM information_schema.columns WHERE table_name = 'workflow_ais' ORDER BY column_name`);
    const indexes = async () => ((await db!.query(`SELECT indexdef FROM pg_indexes WHERE tablename = 'workflow_ais'`)) as Array<{ indexdef: string }>).map(({ indexdef }) => indexdef).filter((text) => !text.includes('"PK_')).sort();
    const [made, unique] = [await columns(), await indexes()];
    const runner = db!.createQueryRunner();
    const migration = new AddWorkflowAis1797402300000();
    await migration.down(runner);
    expect(await columns()).toEqual([]);
    await migration.up(runner);
    expect([await columns(), await indexes()]).toEqual([made, unique]);
    await runner.release();
  });
});
