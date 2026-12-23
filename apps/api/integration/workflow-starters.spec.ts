/**
 * Two server processes starting workflow runs at the same moment, on a real PostgreSQL.
 *
 * ⚠ SQLITE CANNOT SHOW THIS. It has one connection, so one conditional statement settles every race there. On
 * PostgreSQL that statement does not see a row another transaction has not committed, and only the advisory lock
 * (`oneStartAtATime` in `src/workflows/run-places.ts`) keeps two starts from both taking the last place.
 *
 * Run it against any PostgreSQL server whose user may create a database, from `apps/api`:
 *
 *   DATABASE_URL=postgres://user:password@127.0.0.1:5432/postgres bun test integration/workflow-starters.spec.ts
 *
 * It makes a database of its own from the product's migrations, uses only that one and drops it. Without
 * `DATABASE_URL` it is skipped; the migration gate (`bun run test:migrations`) runs it on its own server.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource, In } from "typeorm";

import { validateEnv } from "../src/config/env.validation";
import { databaseUrl } from "../src/database/database";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { engineFixture, holding, ORG, OWNER, refusalOf, running, type EngineFixture } from "../src/workflows/run-places.fixture";
import { WorkflowRun } from "../src/workflows/workflow.entity";
import type { WorkflowActor } from "../src/workflows/workflows.service";

setDefaultTimeout(120_000);

/** The server to use: the caller's, or the migration gate's throwaway one. */
const server = process.env.DATABASE_URL?.startsWith("postgres") ? process.env.DATABASE_URL
  : process.env.PDMUX_MIGRATION_TEST_ISOLATED === "1" ? databaseUrl(validateEnv(process.env), "postgres") : null;
if (server === null) console.warn("Skipped: set DATABASE_URL to a PostgreSQL server to run two workflow starters against it");

/** How many times each race is run: one round can pass by luck. */
const ROUNDS = 25;

const name = `pdmux_starters_${randomUUID().replaceAll("-", "")}`;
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

function ownUrl(): string {
  const url = new URL(server!);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Two processes' worth: an engine each, on a connection pool each, over the one database. */
let a: EngineFixture;
let b: EngineFixture;

beforeAll(async () => {
  if (server === null) return;
  await admin(`CREATE DATABASE "${name}"`);
  const env = { ...process.env, DATABASE_URL: ownUrl() };
  const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, ".."), env, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
  for (let index = 0; index < 2; index++) {
    const source = createAppDataSource(createDataSourceOptions(env));
    await source.initialize();
    sources.push(source);
  }
  a = await engineFixture(sources[0]);
  b = await engineFixture(sources[1]);
});

afterAll(async () => {
  for (const source of sources) await source.destroy();
  if (server !== null) await admin(`DROP DATABASE IF EXISTS "${name}"`);
});

/** A person of its own for each round, so no round counts against another's owner limit. */
function person(): WorkflowActor {
  return { ...OWNER, id: `owner-${randomUUID().slice(0, 8)}` };
}

async function queued(workflowId: string, owner: WorkflowActor): Promise<string> {
  const run = await a.service.runManual(ORG, workflowId, owner, {});
  a.jobs.splice(0);
  return run.id;
}

async function counted(ids: string[]): Promise<number> {
  return a.db.getRepository(WorkflowRun).count({ where: { id: In(ids), status: "running" } });
}

/** The commands of that name that were sent and wait for their answer, in either process. */
function sent(command: string): number {
  return [a, b].reduce((all, side) => all + side.execs.filter((exec) => exec.command === command).length, 0);
}

/**
 * Answers a round's commands until none is left: the one of the run that took the place, then the one of the
 * run that waited for it.
 *
 * ⚠ EVERY ROUND SENDS ITS COMMANDS TO THE ONE HOST, which has two places for them (`HOST_EXEC_CAPACITY`), and the
 * fixture's clock stands still, so a place is never given up by time. A command left without its answer holds
 * its place for good: the commands of two rounds that the retry won held both, the next round's first command
 * waited for a place, rightly, and the round failed with `No command make-11`.
 */
async function answerAll(command: string): Promise<void> {
  for (let left = 4; left > 0; left--) {
    await a.drain();
    await b.drain();
    const side = [a, b].find((one) => one.execs.some((exec) => exec.command === command));
    if (!side) return;
    await side.answer(command);
  }
  throw new Error(`${command} was still being sent`);
}

describe.skipIf(server === null)("two workflow starters on PostgreSQL", () => {
  it("[TC-PDAUTO-134] four starts at once for a workflow of one run start exactly one", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const owner = person();
      const { id } = await a.service.create(ORG, owner, holding("Deploy", { concurrency: { maxRuns: 1 } }));
      const runs = [await queued(id, owner), await queued(id, owner), await queued(id, owner), await queued(id, owner)];
      await Promise.all(runs.map((runId, index) => (index % 2 === 0 ? a : b).engine.start({ runId })));
      expect(await counted(runs), `round ${round}`).toBe(1);
    }
  });

  it("[TC-PDAUTO-738] four starts at once of an owner with three runs going start exactly two, of whatever workflow", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const owner = person();
      const plain = (await a.service.create(ORG, owner, holding("Plain"))).id;
      const grouped = (await a.service.create(ORG, owner, holding("Grouped", { concurrency: { group: `limit-${round}`, mode: "shared" } }))).id;
      const going = [await queued(plain, owner), await queued(plain, owner), await queued(plain, owner)];
      for (const runId of going) await a.engine.start({ runId });
      const late = [await queued(plain, owner), await queued(grouped, owner), await queued(plain, owner), await queued(grouped, owner)];
      await Promise.all(late.map((runId, index) => (index % 2 === 0 ? a : b).engine.start({ runId })));
      expect(await counted([...going, ...late]), `round ${round}`).toBe(5);
    }
  });

  it("[TC-PDAUTO-137] a retry in one process and a start in the other do not both get the place", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const owner = person();
      const { id } = await a.service.create(ORG, owner, running("Deploy", `make-${round}`, { concurrency: { maxRuns: 1 } }));
      const first = (await a.service.runManual(ORG, id, owner, {})).id;
      await a.drain();
      await a.answer(`make-${round}`, { exitCode: 2 });
      const second = await queued(id, owner);
      const step = (await a.steps(first)).get("cmd")!;
      const { revision } = await a.run(first);
      await Promise.all([refusalOf(a.service.retryStep(ORG, first, step.id, owner, revision)), b.engine.start({ runId: second })]);
      expect(await counted([first, second]), `round ${round}`).toBe(1);
      // Only the run that holds the place sends its command.
      await a.drain();
      await b.drain();
      expect(sent(`make-${round}`), `round ${round}, commands sent`).toBe(1);
      await answerAll(`make-${round}`);
    }
  });

  it("[TC-PDFLOW-916] four exclusive runs of one lock group started at once start exactly one, and the next starts after it", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const owner = person();
      const alone = { concurrency: { group: `release-${round}`, mode: "exclusive" } };
      const runs: string[] = [];
      for (let n = 0; n < 4; n++) runs.push(await queued((await a.service.create(ORG, owner, holding(`Deploy ${n}`, alone))).id, owner));
      const start = (ids: string[]): Promise<void[]> => Promise.all(ids.map((runId, index) => (index % 2 === 0 ? a : b).engine.start({ runId })));
      await start(runs);
      expect(await counted(runs), `round ${round}`).toBe(1);
      // Its end and the others' starts at the same moment: still one at a time, and the end wakes the line.
      const rows = await Promise.all(runs.map((id) => a.run(id)));
      const held = rows.find((run) => run.status === "running")!;
      await Promise.all([b.service.cancelRun(ORG, held.id, owner), start(runs.filter((id) => id !== held.id))]);
      await a.drain();
      await b.drain();
      expect(await counted(runs), `round ${round}, after the first ended`).toBe(1);
    }
  });

  it("[TC-PDFLOW-940] a run that waits never starts beside the end that pauses its workflow", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const owner = person();
      const { id } = await a.service.create(ORG, owner, running("Deploy", `ship-${round}`, { pauseOn: ["failed", "cancelled"], concurrency: { maxRuns: 1 } }));
      const first = (await a.service.runManual(ORG, id, owner, {})).id;
      await a.drain();
      const waiting = [await queued(id, owner), await queued(id, owner)];
      // Two starts in the other process while this one ends the run and switches the workflow off.
      await Promise.all([a.service.cancelRun(ORG, first, owner), ...waiting.map((runId) => b.engine.start({ runId }))]);
      await a.drain();
      await b.drain();
      expect(await counted(waiting), `round ${round}`).toBe(0);
      expect(await a.service.get(ORG, id), `round ${round}`).toMatchObject({ enabled: false, paused: { runId: first }, heldRuns: 2 });
      await b.service.setEnabled(ORG, id, owner, true);
      await b.drain();
      expect(await counted(waiting), `round ${round}, switched on`).toBe(1);
    }
  });
});
