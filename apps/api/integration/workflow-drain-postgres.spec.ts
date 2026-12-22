/**
 * Two server processes, one of which turns the drain on while the other starts runs, on a real PostgreSQL.
 *
 * ⚠ SQLITE CANNOT SHOW THIS. It has one connection, so a start and the switch never overlap there. On PostgreSQL a start
 * that read the switch just before it was turned commits after it, unless the two lock each other out (`DRAIN_LOCK` in
 * `src/workflows/drain-switch.ts`): the drain would say it is ready, and a run would begin.
 *
 * Run it against any PostgreSQL server whose user may create a database, from `apps/api`:
 *
 *   DATABASE_URL=postgres://user:password@127.0.0.1:5432/postgres bun test integration/workflow-drain-postgres.spec.ts
 *
 * It makes a database of its own from the product's migrations, uses only that one and drops it. Without
 * `DATABASE_URL` it is skipped; the migration gate (`bun run test:migrations`) runs it on its own server.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource, In } from "typeorm";

import { validateEnv } from "../src/config/env.validation";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { databaseUrl } from "../src/database/database";
import { DrainSwitch } from "../src/workflows/drain-switch";
import { engineFixture, holding, ORG, OWNER, type EngineFixture } from "../src/workflows/run-places.fixture";
import { WorkflowDrain } from "../src/workflows/workflow-drain";
import { WorkflowRun } from "../src/workflows/workflow.entity";

setDefaultTimeout(120_000);

const server = process.env.DATABASE_URL?.startsWith("postgres") ? process.env.DATABASE_URL
  : process.env.PDMUX_MIGRATION_TEST_ISOLATED === "1" ? databaseUrl(validateEnv(process.env), "postgres") : null;
if (server === null) console.warn("Skipped: set DATABASE_URL to a PostgreSQL server to turn the drain against it");

const unrecorded = (): void => undefined;
/** How many times the race is run: one round can pass by luck. */
const ROUNDS = 25;

const name = `pdmux_drain_${randomUUID().replaceAll("-", "")}`;
const sources: DataSource[] = [];

async function admin(statement: string): Promise<void> {
  const source = new DataSource({ type: "postgres", url: server! });
  await source.initialize();
  try {
    await source.query(statement);
  } finally {
    await source.destroy();
  }
}

/** Two processes' worth: an engine, a switch and a drain each, on a connection pool each, over the one database. */
interface Side extends EngineFixture { turn: DrainSwitch; serverDrain: WorkflowDrain }
let a: Side;
let b: Side;

async function side(source: DataSource): Promise<Side> {
  const turn = new DrainSwitch(source.manager);
  const made = await engineFixture(source, { drain: turn });
  const serverDrain = new WorkflowDrain({ switch: turn, runs: source.getRepository(WorkflowRun), engine: made.engine, workflows: async () => true, settings: { resolve: async () => ({ automationPaused: false }) } });
  return Object.assign(made, { turn, serverDrain });
}

beforeAll(async () => {
  if (server === null) return;
  await admin(`CREATE DATABASE "${name}"`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  const env = { ...process.env, DATABASE_URL: url.toString() };
  const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, ".."), env, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
  for (let index = 0; index < 2; index++) {
    const source = createAppDataSource(createDataSourceOptions(env));
    await source.initialize();
    sources.push(source);
  }
  a = await side(sources[0]!);
  b = await side(sources[1]!);
});

afterAll(async () => {
  for (const source of sources) await source.destroy();
  if (server !== null) await admin(`DROP DATABASE IF EXISTS "${name}"`);
});

describe.skipIf(server === null)("the drain over two servers on PostgreSQL", () => {
  it("[TC-PDAUTO-524] once the switch is on, no start of another server that read it off commits after it", async () => {
    const id = (await a.service.create(ORG, OWNER, holding("Raced", { concurrency: undefined }))).id;
    // Exercise both orders explicitly. On a busy database even the longest of the
    // short delays below can let the switch win all 25 races.
    const timings = ["before", "after", ...Array.from({ length: ROUNDS }, (_, round) => round % 6)] as const;
    for (const timing of timings) {
      // An owner of its own for each round, so no round counts against another's limit.
      const owner = { ...OWNER, id: `owner-${randomUUID().slice(0, 8)}` };
      const runs: Array<Pick<WorkflowRun, "id" | "revision">> = [];
      for (let n = 0; n < 4; n++) runs.push(await a.service.runManual(ORG, id, owner, {}));
      a.jobs.splice(0);
      const running = (): Promise<number> => b.db.getRepository(WorkflowRun).count({ where: { id: In(runs.map((run) => run.id)), status: "running" } });
      const startAll = () => Promise.all(runs.map((run) => a.engine.start({ runId: run.id, revision: run.revision })));
      const starts = timing === "after" ? null : startAll();
      if (timing === "before") await starts;
      if (typeof timing === "number") await Bun.sleep(timing);
      await b.turn.turn(true, "Dana");
      const atTurn = await running();
      if (timing === "before") expect(atTurn).toBe(runs.length);
      if (timing === "after") expect(atTurn).toBe(0);
      await (starts ?? startAll());
      expect(await running()).toBe(atTurn);
      await b.turn.turn(false, "Dana");
      await b.db.getRepository(WorkflowRun).update({ id: In(runs.map((run) => run.id)) }, { status: "cancelled" });
      a.jobs.splice(0);
    }
  });

  it("[TC-PDAUTO-524] a start whose statement waits while the switch is being turned is held when it goes on", async () => {
    const id = (await a.service.create(ORG, OWNER, holding("Waits"))).id;
    const run = await a.service.runManual(ORG, id, { ...OWNER, id: "owner-waits" }, {});
    const turning = b.db.createQueryRunner();
    await turning.connect();
    await turning.startTransaction();
    await turning.query(`SELECT pg_advisory_xact_lock(hashtextextended('workflow-drain', 0))`);
    const start = a.engine.start({ runId: run.id, revision: run.revision });
    await Bun.sleep(300);
    expect((await a.run(run.id)).status).toBe("queued");
    await turning.query(`INSERT INTO "app_setting" ("key", "value") VALUES ('workflowsDraining', 'true') ON CONFLICT ("key") DO UPDATE SET "value" = 'true'`);
    await turning.commitTransaction();
    await turning.release();
    await start;
    expect((await a.run(run.id)).status).toBe("queued");
    expect((await a.service.getRun(ORG, run.id)).queueReason).toEqual({ code: "DRAINING" });
    await b.turn.turn(false, "Dana");
    // Left alone by the next test's queue.
    await a.db.getRepository(WorkflowRun).update({ id: run.id }, { status: "cancelled" });
  });

  it("[TC-PDAUTO-526] the counts and the times are read from PostgreSQL as they are from SQLite", async () => {
    const id = (await a.service.create(ORG, OWNER, holding("Counted"))).id;
    const run = await a.service.runManual(ORG, id, { ...OWNER, id: "owner-counts" }, {});
    await a.drain();
    const before = Date.now();
    const { drain } = await b.serverDrain.turn(true, "Dana", unrecorded);
    expect(drain).toMatchObject({ state: "ready", by: "Dana", running: 0, cleanups: 0, waitingForPerson: 1, standing: 0, workflowsOff: false });
    expect(Math.abs(Date.parse(drain.since!) - before)).toBeLessThan(60_000);
    const late = await a.service.runManual(ORG, id, { ...OWNER, id: "owner-counts" }, {});
    await a.drain();
    expect((await b.serverDrain.view()).queued).toBeGreaterThanOrEqual(1);
    expect((await a.run(late.id)).status).toBe("queued");
    await b.serverDrain.turn(false, "Dana", unrecorded);
    await b.drain();
    expect((await a.run(late.id)).status).toBe("running");
    expect((await a.run(run.id)).status).toBe("running");
    expect((await b.engine.drainEnd())!.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("[TC-PDAUTO-579] the end of the drain wakes the runs that waited in the order they were made, however many, with one job from the request", async () => {
    const id = (await a.service.create(ORG, OWNER, holding("Many"))).id;
    await b.turn.turn(true, "Dana");
    const first = await a.service.runManual(ORG, id, { ...OWNER, id: "owner-many" }, {});
    const base = await a.run(first.id);
    const rows = Array.from({ length: 250 }, (_, index) => ({ ...base, id: randomUUID(), ownerId: `many-${index}`, createdAt: new Date(base.createdAt.getTime() + 1 + Math.floor(index / 3)) }));
    await a.db.getRepository(WorkflowRun).insert(rows as never);
    const order = [base, ...rows.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || (x.id < y.id ? -1 : 1))].map((run) => run.id);
    a.jobs.splice(0);
    b.jobs.splice(0);
    b.audits.splice(0);
    await b.serverDrain.turn(false, "Dana", unrecorded);
    expect(b.jobs).toHaveLength(1);
    await b.drain();
    const started = b.audits.filter((entry) => entry.action === "workflow.run.start").map((entry) => entry.metadata?.runId);
    expect(started.filter((run) => order.includes(String(run)))).toEqual(order);
    await a.db.getRepository(WorkflowRun).update({ workflowId: id }, { status: "cancelled" });
  });

  it("[TC-PDAUTO-579] a run whose start waits while the switch is being turned keeps its place in its group's line", async () => {
    const owner = { ...OWNER, id: "owner-line" };
    const group = { concurrency: { group: "line", mode: "exclusive", waitMinutes: 30 } };
    const made: string[] = [];
    for (const title of ["First", "Second"]) {
      const { id } = await a.service.create(ORG, OWNER, holding(title, group));
      made.push((await a.service.runManual(ORG, id, owner, {})).id);
      await a.drain();
    }
    const second = await a.run(made[1]!);
    expect(second).toMatchObject({ status: "queued", lockWaiting: true });
    expect(second.lockWaitSince).not.toBeNull();
    const turning = b.db.createQueryRunner();
    await turning.connect();
    await turning.startTransaction();
    await turning.query(`SELECT pg_advisory_xact_lock(hashtextextended('workflow-drain', 0))`);
    const start = a.engine.start({ runId: second.id });
    await Bun.sleep(300);
    await turning.query(`INSERT INTO "app_setting" ("key", "value") VALUES ('workflowsDraining', 'true') ON CONFLICT ("key") DO UPDATE SET "value" = 'true'`);
    await turning.commitTransaction();
    await turning.release();
    await start;
    expect(await a.run(second.id)).toMatchObject({ status: "queued", lockWaiting: false, lockLineSince: null, lockWaitSince: second.lockWaitSince });
    await b.turn.turn(false, "Dana");
    await a.db.getRepository(WorkflowRun).update({ id: In(made) }, { status: "cancelled" });
  });
});
