/**
 * The connections a desktop's API has to its one SQLite file, opened as the API opens them, and what becomes of writes
 * that meet: `database.sql` and the job queue on it, and the product's own TypeORM connection. Started by
 * `database/sqlite-writers.spec.ts` in a process of its own, because the provider is read when the modules load, and so
 * that a wait that sleeps on the thread shows as a pause of this process. Prints what it found as one line of JSON.
 */
import type { Repository } from "typeorm";

import { validateEnv } from "../config/env.validation";
import { createAppDataSource } from "../database/app-data-source";
import { Database } from "../database/database";
import { LocalJobQueue } from "../jobs-local/local-job.queue";
import { UserLayout } from "../prefs/user-layout.entity";

/** How long the transaction that others meet stays open. */
const OPEN_MS = 400;
const ROUNDS = 40;

/** Why a transaction here ends in a rollback. */
const TAKEN_BACK = "taken back";

/** A row of the product's own. */
const layout = (name: string): Parameters<Repository<UserLayout>["insert"]>[0] => ({ userId: "owner", name, isDefault: false, payload: {} });
const refusal = (error: unknown): string => (error instanceof Error ? `${String(Reflect.get(error, "code") ?? error.name)}` : "unknown");

/** Runs `work` and says for how long at most nothing else in the process had a turn. */
async function pauses<T>(work: () => Promise<T>): Promise<{ found: T; longestPauseMs: number }> {
  let last = performance.now();
  let longest = 0;
  const look = (): void => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(look, 5);
  try {
    const found = await work();
    look();
    return { found, longestPauseMs: Math.round(longest) };
  } finally {
    clearInterval(timer);
  }
}

async function main(): Promise<void> {
  const database = new Database(validateEnv(process.env));
  await database.connect();
  const { sql } = database;
  const source = createAppDataSource();
  await source.initialize();
  const layouts = source.getRepository(UserLayout);
  const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
  const ran: string[] = [];
  await queue.process("note", async (payload) => { ran.push((payload as { name: string }).name); });
  await queue.start();
  await sql`CREATE TABLE "counted" ("id" integer PRIMARY KEY, "n" integer NOT NULL)`;
  await sql`CREATE TABLE "stored" ("name" text NOT NULL)`;
  await sql`INSERT INTO "counted" VALUES (1, 0)`;

  /** What four other callers store while `open` is a transaction that ends in a rollback, and which of it is there afterwards. */
  async function beside(open: () => Promise<unknown>, tag: string): Promise<{ refused: string[]; kept: string[]; readMs: number }> {
    const refused: string[] = [];
    const attempt = (work: Promise<unknown>): Promise<void> => work.then(() => undefined, (error: unknown) => { refused.push(refusal(error)); });
    const transaction = open().then(() => "stored", (error: unknown) => (error instanceof Error ? error.message : "unknown"));
    await Bun.sleep(OPEN_MS / 8);
    const asked = performance.now();
    const read = sql`SELECT count(*) FROM "stored"`.then(() => performance.now() - asked);
    await Promise.all([
      attempt(layouts.insert(layout(`insert ${tag}`))),
      attempt(layouts.save(layouts.create({ userId: "owner", name: `save ${tag}`, isDefault: false, payload: {} }))),
      attempt(sql`INSERT INTO "stored" VALUES (${`sql ${tag}`})`),
      attempt(queue.enqueue("note", { name: `job ${tag}` })),
    ]);
    if (await transaction !== TAKEN_BACK) throw new Error(`The transaction of ${tag} was to be taken back`);
    for (let waited = 0; waited < 2_000 && !ran.includes(`job ${tag}`); waited += 10) await Bun.sleep(10);
    const stored = [
      ...(await layouts.find()).map((row) => row.name),
      ...(await sql<Array<{ name: string }>>`SELECT "name" FROM "stored"`).map((row) => row.name),
      ...ran,
    ];
    return { refused, kept: stored.filter((name) => name.endsWith(tag)).sort(), readMs: Math.round(await read) };
  }

  const typeorm = await pauses(() => beside(() => source.transaction(async (manager) => {
    await manager.getRepository(UserLayout).insert(layout("inside product"));
    await Bun.sleep(OPEN_MS);
    throw new Error(TAKEN_BACK);
  }), "product"));

  const own = await pauses(() => beside(() => sql.begin(async (tx) => {
    await tx`INSERT INTO "stored" VALUES (${"inside settings"})`;
    await Bun.sleep(OPEN_MS);
    throw new Error(TAKEN_BACK);
  }), "settings"));

  /** Two callers that each read a number and store the next one, in transactions, with jobs put in beside them. */
  const both = await pauses(async () => {
    const refused: string[] = [];
    const rounds = async (work: (round: number) => Promise<unknown>): Promise<void> => {
      for (let round = 0; round < ROUNDS; round += 1) {
        await work(round).catch((error: unknown) => { refused.push(refusal(error)); });
      }
    };
    await Promise.all([
      rounds(() => source.transaction(async (manager) => {
        const [row] = await manager.query<Array<{ n: number }>>(`SELECT "n" FROM "counted" WHERE "id" = 1`);
        await Bun.sleep(1);
        await manager.query(`UPDATE "counted" SET "n" = ? WHERE "id" = 1`, [(row?.n ?? 0) + 1]);
      })),
      rounds(() => sql.begin(async (tx) => {
        const [row] = await tx<Array<{ n: number }>>`SELECT "n" FROM "counted" WHERE "id" = 1`;
        await Bun.sleep(1);
        await tx`UPDATE "counted" SET "n" = ${(row?.n ?? 0) + 1} WHERE "id" = 1`;
      })),
      rounds((round) => queue.enqueue("note", { name: `beside ${round}` })),
    ]);
    const jobs = (): string[] => ran.filter((name) => name.startsWith("beside"));
    for (let waited = 0; waited < 5_000 && jobs().length < ROUNDS; waited += 10) await Bun.sleep(10);
    // One that ran again would do so about now: the queue looks every 10 ms.
    await Bun.sleep(100);
    const [row] = await sql<Array<{ n: number }>>`SELECT "n" FROM "counted" WHERE "id" = 1`;
    return { refused, counted: row?.n, jobsRun: jobs().length, jobsNamed: new Set(jobs()).size };
  });

  process.stdout.write(`${JSON.stringify({ typeorm, own, both, rounds: ROUNDS })}\n`);
  queue.close();
  await source.destroy();
  await database.close();
  process.exit(0);
}

void main();
