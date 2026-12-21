import { afterEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOBS, type BackoffOptions, type JobReference } from "@podosoft/podokit-runtime";
import {
  LocalJobQueue,
  nextScheduledTime,
  retryDelayMs,
  STALLED_JOB_ERROR,
  type ScheduleTimer,
  UNSTORED_JOB_ERROR,
} from "./local-job.queue";
import { jobsLocalModule } from "./jobs-local.module";
import { validateEnv } from "../config/env.validation";
import { PROVIDERS } from "../config/providers";
import { DATABASE, ServiceRegistry } from "../core/services";
import { databaseUrl, type Database as AppDatabase } from "../database/database";
import { waitingSqlite } from "../database/sqlite-wait";

let sql: SQL | undefined;

afterEach(async () => {
  await sql?.close();
  sql = undefined;
});

describe("local job queue", () => {
  it("persists and processes a job", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    const payloads: unknown[] = [];
    await queue.process("demo", (payload) => { payloads.push(payload); });
    const job = await queue.enqueue("demo", { text: "hello" });
    expect(await queue.runOnce()).toBe(true);
    expect(payloads).toEqual([{ text: "hello" }]);
    await expect(queue.get(job.id)).resolves.toMatchObject({
      status: "completed",
      attempts: 1,
    });
    queue.close();
  });

  it("creates its table on a later start after the database was unreachable", async () => {
    const database = new SQL(":memory:");
    sql = database;
    let unreachable = true;
    const flaky = new Proxy(database, {
      apply: (target, thisArg, args) =>
        unreachable
          ? Promise.reject(new Error("Connection refused"))
          : Reflect.apply(target, thisArg, args),
    });
    const queue = new LocalJobQueue(flaky, { pollIntervalMs: 10 });
    const payloads: unknown[] = [];
    await queue.process("demo", (payload) => { payloads.push(payload); });

    await expect(queue.start()).rejects.toThrow("Connection refused");
    unreachable = false;
    await queue.start();
    await queue.enqueue("demo", { text: "after outage" });
    for (let waited = 0; payloads.length === 0 && waited < 1_000; waited += 10) await Bun.sleep(10);
    expect(payloads).toEqual([{ text: "after outage" }]);
    queue.close();
  });

  it("retries failures and records the final error", async () => {
    sql = new SQL(":memory:");
    let now = 1_000;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => now });
    await queue.process("fail", () => { throw new Error("expected failure"); });
    const job = await queue.enqueue("fail", {}, { attempts: 2 });
    expect(await queue.runOnce()).toBe(true);
    expect((await queue.get(job.id))?.status).toBe("waiting");
    now += 10;
    expect(await queue.runOnce()).toBe(true);
    await expect(queue.get(job.id)).resolves.toMatchObject({
      status: "failed",
      attempts: 2,
      error: "expected failure",
    });
    queue.close();
  });
});

describe("local job queue beside another connection of the same process", () => {
  it("stores and runs each job once while that connection keeps transactions open", async () => {
    const root = mkdtempSync(join(tmpdir(), "local-job-queue-"));
    const file = join(root, "app.sqlite");
    const other = new Database(file, { create: true, strict: true });
    // As `Database` opens it on SQLite.
    const open = (): SQL => new SQL(`sqlite://${file}`, { adapter: "sqlite" });
    sql = waitingSqlite(open(), open);
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    try {
      other.run("PRAGMA journal_mode = WAL");
      other.run("CREATE TABLE note (text TEXT NOT NULL)");
      const ran: string[] = [];
      await queue.process("demo", (_payload, job) => { ran.push(job.id); }, { concurrency: 4 });
      await queue.start();
      const transactions = (async () => {
        for (let index = 0; index < 6; index += 1) {
          for (;;) {
            try {
              other.run("BEGIN IMMEDIATE");
              break;
            } catch {
              await Bun.sleep(1);
            }
          }
          other.run("INSERT INTO note VALUES ('held')");
          await Bun.sleep(20);
          other.run("COMMIT");
          await Bun.sleep(5);
        }
      })();
      const added: Array<Promise<JobReference>> = [];
      for (let index = 0; index < 40; index += 1) {
        added.push(queue.enqueue("demo", { index }));
        await Bun.sleep(2);
      }
      const ids = (await Promise.all(added)).map((job) => job.id);
      await transactions;
      for (let waited = 0; ran.length < ids.length && waited < 2_000; waited += 10) await Bun.sleep(10);
      expect([...ran].sort()).toEqual([...ids].sort());
    } finally {
      queue.close();
      other.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("local job queue while a transaction of the same `database.sql` is open", () => {
  async function queueOnFile(): Promise<{ sql: SQL; queue: LocalJobQueue; remove: () => void }> {
    const root = mkdtempSync(join(tmpdir(), "local-job-queue-"));
    const open = (): SQL => new SQL(`sqlite://${join(root, "app.sqlite")}`, { adapter: "sqlite" });
    sql = waitingSqlite(open(), open);
    await sql`PRAGMA journal_mode = WAL`;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    await queue.initialize();
    return { sql, queue, remove: () => rmSync(root, { recursive: true, force: true }) };
  }

  it("keeps a job added meanwhile when that transaction is rolled back", async () => {
    const { sql: database, queue, remove } = await queueOnFile();
    try {
      const transaction = database.begin(async () => {
        await Bun.sleep(30);
        throw new Error("rolled back");
      }).catch((error: Error) => error.message);
      await Bun.sleep(5);
      const job = await queue.enqueue("demo", {});
      expect(await transaction).toBe("rolled back");
      await expect(queue.get(job.id)).resolves.toMatchObject({ status: "waiting" });
    } finally {
      queue.close();
      remove();
    }
  });

  it("starts a job that the transaction itself adds after the commit, and never after a rollback", async () => {
    const { sql: database, queue, remove } = await queueOnFile();
    const ran: unknown[] = [];
    try {
      await queue.process("demo", (payload) => { ran.push(payload); });
      await queue.start();
      const add = (payload: string, fails: boolean): Promise<JobReference> => database.begin(async () => {
        const job = await queue.enqueue("demo", payload);
        await expect(queue.get(job.id)).resolves.toMatchObject({ status: "waiting" });
        // Several turns of the poll loop.
        await Bun.sleep(50);
        expect(ran).toEqual([]);
        if (fails) throw new Error("rolled back");
        return job;
      });
      const started = performance.now();
      await expect(add("gone", true)).rejects.toThrow("rolled back");
      const job = await add("stored", false);
      expect(performance.now() - started).toBeLessThan(2_000);
      for (let waited = 0; ran.length === 0 && waited < 2_000; waited += 10) await Bun.sleep(10);
      await Bun.sleep(30);
      expect(ran).toEqual(["stored"]);
      await expect(queue.get(job.id)).resolves.toMatchObject({ status: "completed" });
    } finally {
      queue.close();
      remove();
    }
  });
});

describe("local job queue that closes while a claim waits for the database", () => {
  /** A queue whose claim of a new job waits for another connection's transaction, and is then closed. */
  async function closedDuringClaim(wrap: (database: SQL) => SQL = (database) => database, closes = "queue"): Promise<{
    database: SQL;
    job: JobReference;
    ran: () => number;
    settle: () => Promise<void>;
    remove: () => void;
  }> {
    const root = mkdtempSync(join(tmpdir(), "local-job-queue-"));
    const file = join(root, "app.sqlite");
    const other = new Database(file, { create: true, strict: true });
    other.run("PRAGMA journal_mode = WAL");
    const open = (): SQL => new SQL(`sqlite://${file}`, { adapter: "sqlite" });
    const database = waitingSqlite(open(), open);
    sql = database;
    const queue = new LocalJobQueue(wrap(database), { pollIntervalMs: 10 });
    let runs = 0;
    const stop = await queue.process("demo", () => { runs += 1; });
    await queue.start();
    await Bun.sleep(5);
    const job = await queue.enqueue("demo", {});
    other.run("BEGIN IMMEDIATE");
    await Bun.sleep(40);
    if (closes === "queue") queue.close();
    else await stop();
    other.run("COMMIT");
    other.close();
    return {
      database,
      job,
      ran: () => runs,
      settle: async () => {
        await Bun.sleep(60);
        queue.close();
      },
      remove: () => rmSync(root, { recursive: true, force: true }),
    };
  }

  // A module removes its handler at shutdown, some time before the queue closes.
  it.each(["queue", "handler"])("leaves the job to the next process, without counting an attempt (%s)", async (closes) => {
    const { database, job, ran, settle, remove } = await closedDuringClaim(undefined, closes);
    try {
      await settle();
      expect(ran()).toBe(0);
      const next = new LocalJobQueue(database, { pollIntervalMs: 10 });
      await expect(next.get(job.id)).resolves.toMatchObject({ status: "waiting", attempts: 0 });
      let runs = 0;
      await next.process("demo", () => { runs += 1; });
      expect(await next.runOnce()).toBe(true);
      expect(runs).toBe(1);
      await expect(next.get(job.id)).resolves.toMatchObject({ status: "completed", attempts: 1 });
      next.close();
    } finally {
      remove();
    }
  });

  it("leaves it as a stopped process does when it cannot be given back", async () => {
    const { database, job, ran, settle, remove } = await closedDuringClaim((database) =>
      refusing(database, (text) => text.includes('"attempts" - 1')));
    try {
      await settle();
      expect(ran()).toBe(0);
      const next = new LocalJobQueue(database, { pollIntervalMs: 10, now: () => Date.now() + 61_000 });
      let runs = 0;
      await next.process("demo", () => { runs += 1; });
      expect(await next.runOnce()).toBe(true);
      expect(runs).toBe(1);
      await expect(next.get(job.id)).resolves.toMatchObject({ status: "completed" });
      next.close();
    } finally {
      remove();
    }
  });

  it("claims nothing once it is closed", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    const job = await queue.enqueue("demo", {});
    queue.close();
    expect(await queue.runOnce()).toBe(false);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "waiting", attempts: 0 });
  });
});

/** Passes statements on, except the ones `refuse` picks by their text and values. */
function refusing(database: SQL, refuse: (text: string, values: unknown[]) => boolean): SQL {
  return new Proxy(database, {
    apply: (target, thisArg, args: unknown[]) =>
      Array.isArray(args[0]) && "raw" in args[0] && refuse(args[0].join("?"), args.slice(1))
        ? Promise.reject(new Error("the write was refused"))
        : Reflect.apply(target, thisArg, args),
  });
}

describe("local job queue whose handler was removed", () => {
  it("leaves its jobs in the queue, and still fails one that never had a handler", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    const runs: string[] = [];
    const stops = [
      await queue.process("shared", () => void runs.push("shared")),
      await queue.process("own", () => void runs.push("own"), { concurrency: 1 }),
    ];
    await queue.start();
    for (const stop of stops) await stop();
    const jobs = [await queue.enqueue("shared", {}), await queue.enqueue("own", {}), await queue.enqueue("unknown", {})];
    await Bun.sleep(60);
    expect(await Promise.all(jobs.map(({ id }) => queue.get(id)))).toMatchObject([
      { status: "waiting", attempts: 0 },
      { status: "waiting", attempts: 0 },
      { status: "failed", error: "No handler is registered for job unknown" },
    ]);

    // A new handler runs them, and the first one's stop does not remove it.
    await queue.process("shared", () => void runs.push("shared again"));
    await queue.process("own", () => void runs.push("own again"), { concurrency: 1 });
    for (const stop of stops) await stop();
    for (let waited = 0; runs.length < 2 && waited < 500; waited += 10) await Bun.sleep(10);
    expect(runs.sort()).toEqual(["own again", "shared again"]);
    queue.close();
  });
});

describe("local job queue while the app starts", () => {
  const waitFor = async (done: () => boolean): Promise<void> => {
    for (let waited = 0; !done() && waited < 2_000; waited += 5) await Bun.sleep(5);
  };

  it("leaves a job waiting until its handler is registered, and fails one without a handler after that", async () => {
    sql = new SQL(":memory:");
    let startupDone = (): void => undefined;
    const startup = new Promise<void>((resolve) => { startupDone = resolve; });
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, handlersRegistered: () => startup });
    const runs: string[] = [];
    await queue.process("early", () => void runs.push("early"));
    const jobs = [await queue.enqueue("shared", {}), await queue.enqueue("own", {}), await queue.enqueue("unknown", {})];
    await queue.start();

    // A start hook may add a job and need it done: one whose handler is there runs.
    const early = await queue.enqueue("early", {});
    await waitFor(() => runs.length > 0);
    expect(runs).toEqual(["early"]);
    await Bun.sleep(60);
    expect(await queue.get(early.id)).toMatchObject({ status: "completed" });
    const waiting = { status: "waiting", attempts: 0 };
    expect(await Promise.all(jobs.map(({ id }) => queue.get(id)))).toMatchObject([waiting, waiting, waiting]);

    // A handler that is registered later in the start gets its jobs at once, whichever slot it uses.
    await queue.process("shared", () => void runs.push("shared"));
    await queue.process("own", () => void runs.push("own"), { concurrency: 1 });
    await waitFor(() => runs.length === 3);
    expect(runs.sort()).toEqual(["early", "own", "shared"]);
    expect(await queue.get(jobs[2]?.id ?? "")).toMatchObject(waiting);

    startupDone();
    await Bun.sleep(60);
    expect(await queue.get(jobs[2]?.id ?? "")).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "No handler is registered for job unknown",
    });
    // As without a start to wait for: registered afterwards, a handler gets the jobs added from then on.
    await queue.process("unknown", () => void runs.push("late"));
    await queue.enqueue("unknown", {});
    await waitFor(() => runs.length === 4);
    expect(runs).toContain("late");
    queue.close();
  });

  it("fails no job when the app does not start", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql, {
      pollIntervalMs: 10,
      handlersRegistered: () => Promise.reject(new Error("a start hook failed")),
    });
    const job = await queue.enqueue("demo", {});
    await queue.start();
    await Bun.sleep(60);
    expect(await queue.get(job.id)).toMatchObject({ status: "waiting", attempts: 0 });
    queue.close();
  });

  it.skipIf(PROVIDERS.jobs !== "local")("waits for a slow start hook before the one that registers the handler", async () => {
    sql = new SQL(":memory:");
    const services = new ServiceRegistry();
    services.register(DATABASE, { sql } as AppDatabase);
    jobsLocalModule.configure?.(validateEnv({ NODE_ENV: "test" }), services);
    const jobs = services.resolve(JOBS);
    const runs: unknown[] = [];
    services.onStart(() => Bun.sleep(400));
    services.onStart(async () => { await jobs.process("report", (payload) => void runs.push(payload)); });
    const left = await jobs.enqueue("report", "left by the last process");
    const unknown = await jobs.enqueue("unknown", {});

    await services.start();
    await waitFor(() => runs.length > 0);
    expect(runs).toEqual(["left by the last process"]);
    await Bun.sleep(300);
    expect(await jobs.get(left.id)).toMatchObject({ status: "completed", attempts: 1 });
    expect(await jobs.get(unknown.id)).toMatchObject({ status: "failed" });
    await services.close();
  });
});

describe("local job queue when the end of a job cannot be recorded", () => {
  it("records a finished job again instead of running it again", async () => {
    sql = new SQL(":memory:");
    let refusals = 2;
    const flaky = refusing(sql, (text) => text.includes("'completed'") && refusals-- > 0);
    const queue = new LocalJobQueue(flaky, { pollIntervalMs: 10 });
    let runs = 0;
    await queue.process("demo", () => { runs += 1; });
    const job = await queue.enqueue("demo", {}, { attempts: 3 });
    expect(await queue.runOnce()).toBe(true);
    await Bun.sleep(15);
    expect(await queue.runOnce()).toBe(false);
    expect(runs).toBe(1);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "completed", attempts: 1 });
    queue.close();
  });

  it("does not run a finished job again because older ones could not be removed", async () => {
    sql = new SQL(":memory:");
    let refusals = 1;
    const flaky = refusing(sql, (text) => text.includes("DELETE") && refusals-- > 0);
    const queue = new LocalJobQueue(flaky, { pollIntervalMs: 10 });
    let runs = 0;
    await queue.process("demo", () => { runs += 1; });
    const job = await queue.enqueue("demo", {}, { attempts: 2, keepCompleted: 0 });
    expect(await queue.runOnce()).toBe(true);
    await Bun.sleep(15);
    expect(await queue.runOnce()).toBe(false);
    expect(runs).toBe(1);
    await expect(queue.get(job.id)).resolves.toBeNull();
    queue.close();
  });

  it("records a failed job again, so its last attempt is not followed by another", async () => {
    sql = new SQL(":memory:");
    let refusals = 1;
    const flaky = refusing(sql, (text) => text.includes('SET "status" = ?') && refusals-- > 0);
    let now = 1_000;
    const queue = new LocalJobQueue(flaky, { pollIntervalMs: 10, now: () => now });
    let runs = 0;
    await queue.process("demo", () => { runs += 1; throw new Error("expected failure"); });
    const job = await queue.enqueue("demo", {});
    await queue.runOnce().catch(() => undefined);
    now += 61_000;
    await queue.runOnce();
    expect(runs).toBe(1);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "failed", attempts: 1, error: "expected failure" });
    queue.close();
  });

  it("leaves a job alone that was claimed again after a record whose answer was lost", async () => {
    sql = new SQL(":memory:");
    let lost = false;
    const flaky = new Proxy(sql, {
      apply: (target, thisArg, args: unknown[]) => {
        const stored: unknown = Reflect.apply(target, thisArg, args);
        if (lost || !Array.isArray(args[0]) || !args[0].join("?").includes('SET "status" = ?')) return stored;
        lost = true;
        return (stored as Promise<unknown>).then(() => { throw new Error("the connection was lost"); });
      },
    });
    const queue = new LocalJobQueue(flaky, { pollIntervalMs: 50 });
    let runs = 0;
    await queue.process("demo", () => {
      runs += 1;
      if (runs === 1) throw new Error("expected failure");
    }, { concurrency: 2 });
    const job = await queue.enqueue("demo", {}, { attempts: 3, backoff: { type: "fixed", delayMs: 0 } });
    const first = queue.runOnce();
    for (let waited = 0; !lost && waited < 1_000; waited += 1) await Bun.sleep(1);
    expect(await queue.runOnce()).toBe(true);
    expect(await first).toBe(true);
    expect(await queue.runOnce()).toBe(false);
    expect(runs).toBe(2);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "completed", attempts: 2 });
    queue.close();
  });

  it("does not take its own finished job for stalled once the database answers again", async () => {
    sql = new SQL(":memory:");
    const time = manualTime(1_000);
    let refused = false;
    const flaky = refusing(sql, (text) => refused && text.includes("UPDATE"));
    const queue = new LocalJobQueue(flaky, { pollIntervalMs: 10, now: time.now, timer: time.timer });
    let runs = 0;
    await queue.process("demo", () => { runs += 1; refused = true; }, { concurrency: 2 });
    const job = await queue.enqueue("demo", {});
    const running = queue.runOnce();
    for (let waited = 0; runs === 0 && waited < 1_000; waited += 5) await Bun.sleep(5);
    // Longer than the 60 seconds after which a job without a heartbeat is taken for stalled.
    for (let at = 5_000; at <= 80_000; at += 5_000) {
      time.advance(at);
      await Bun.sleep(1);
    }
    refused = false;
    expect(await queue.runOnce()).toBe(false);
    time.advance(95_000);
    expect(await running).toBe(true);
    expect(runs).toBe(1);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "completed", attempts: 1 });
    expect(time.waiting()).toBe(0);
    queue.close();
  });

  it("leaves a job whose end could not be recorded to the next process once the queue closes", async () => {
    sql = new SQL(":memory:");
    const flaky = refusing(sql, (text) => text.includes("'completed'"));
    const queue = new LocalJobQueue(flaky, { pollIntervalMs: 10 });
    await queue.process("demo", () => undefined);
    const job = await queue.enqueue("demo", {});
    const running = queue.runOnce().then(() => "recorded", (error: Error) => error.message);
    await Bun.sleep(15);
    queue.close();
    expect(await running).toBe("the write was refused");

    const next = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => Date.now() + 61_000 });
    let runs = 0;
    await next.process("demo", () => { runs += 1; });
    expect(await next.runOnce()).toBe(true);
    expect(runs).toBe(1);
    await expect(next.get(job.id)).resolves.toMatchObject({ status: "completed", attempts: 2 });
    next.close();
  });
});

describe("local job queue when the database does not accept an error's text", () => {
  /** Refuses a text value that holds `part`, as PostgreSQL refuses a NUL. */
  const refusesText = (database: SQL, part: string): SQL =>
    refusing(database, (_text, values) => values.some((value) => typeof value === "string" && value.includes(part)));

  it("records a failure whose message quotes a NUL, and goes on with the other jobs", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(refusesText(sql, "\0"), { pollIntervalMs: 10 });
    let others = 0;
    await queue.process("parse", () => { JSON.parse("\0"); });
    await queue.process("other", () => { others += 1; });
    const job = await queue.enqueue("parse", {});
    await queue.enqueue("other", {});
    await queue.start();
    for (let waited = 0; others === 0 && waited < 500; waited += 10) await Bun.sleep(10);
    expect(others).toBe(1);
    const stored = await queue.get(job.id);
    expect(stored).toMatchObject({ status: "failed", attempts: 1 });
    expect(stored?.error).toMatch(/^JSON Parse error: /);
    queue.close();
  });

  it("cuts a long message between two characters", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    await queue.process("demo", () => { throw new Error(`${"x".repeat(1_999)}\u{1F600}`); });
    const job = await queue.enqueue("demo", {});
    await queue.runOnce();
    expect((await queue.get(job.id))?.error).toBe("x".repeat(1_999));
    queue.close();
  });

  it("records a fixed text in the end when it refuses the message for another reason", async () => {
    sql = new SQL(":memory:");
    // As a PostgreSQL database that is not in UTF-8 refuses a character it does not know.
    const queue = new LocalJobQueue(refusesText(sql, "\u{1F600}"), { pollIntervalMs: 10 });
    await queue.process("demo", () => { throw new Error("no \u{1F600}"); });
    const job = await queue.enqueue("demo", {});
    await Promise.race([queue.runOnce(), Bun.sleep(1_000)]);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "failed", error: UNSTORED_JOB_ERROR });
    queue.close();
  });

  it("keeps the message through a longer outage", async () => {
    sql = new SQL(":memory:");
    let refusals = 0;
    const flaky = refusing(sql, (text) => text.includes('SET "status" = ?') && (refusals += 1) <= 7);
    const queue = new LocalJobQueue(flaky, { pollIntervalMs: 10, heartbeatMs: 20, stalledAfterMs: 1_000 });
    await queue.process("demo", () => { throw new Error("expected failure"); });
    const job = await queue.enqueue("demo", {});
    expect(await queue.runOnce()).toBe(true);
    expect(refusals).toBe(8);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "failed", error: "expected failure" });
    queue.close();
  });
});

const postgres = PROVIDERS.database === "postgres" && Boolean(process.env.DATABASE_URL || process.env.POSTGRES_HOST);

// Runs against the PostgreSQL the app's environment names; skipped when neither is
// set. Its table is a temporary one, so the app's own jobs are not touched.
describe.skipIf(!postgres)("local job queue in PostgreSQL", () => {
  it("records failures whose messages PostgreSQL does not accept as they are", async () => {
    sql = new SQL(databaseUrl(validateEnv(process.env)), { max: 1 });
    await sql`SET search_path TO pg_temp`;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    const errors = ["a\0b", "a\uD83D b", `${"x".repeat(1_999)}\u{1F600}`];
    await queue.process("demo", (payload) => { throw new Error(errors[payload as number]); });
    const stored: unknown[] = [];
    for (const index of errors.keys()) {
      const job = await queue.enqueue("demo", index);
      await Promise.race([queue.runOnce(), Bun.sleep(1_000)]);
      stored.push((await queue.get(job.id))?.error);
    }
    expect(stored).toEqual(["ab", "a\uFFFD b", "x".repeat(1_999)]);
    queue.close();
  });
});

describe("local job queue after a stopped process", () => {
  async function leaveRunning(database: SQL, id: string, attempts: number, updatedAt: number): Promise<void> {
    await database`
      UPDATE "podokit_job" SET "status" = 'active', "attempts" = ${attempts}, "updatedAt" = ${updatedAt}
      WHERE "id" = ${id}
    `;
  }

  it("runs a job a stopped process left running once more", async () => {
    sql = new SQL(":memory:");
    let now = 1_000;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => now });
    const payloads: unknown[] = [];
    await queue.process("demo", (payload) => { payloads.push(payload); });
    const job = await queue.enqueue("demo", { text: "interrupted" });
    await leaveRunning(sql, job.id, 1, now);

    // Its heartbeat is recent: another live process may still run it.
    now += 30_000;
    expect(await queue.runOnce()).toBe(false);
    expect(payloads).toEqual([]);

    now += 31_000;
    expect(await queue.runOnce()).toBe(true);
    expect(payloads).toEqual([{ text: "interrupted" }]);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "completed", attempts: 2 });
    queue.close();
  });

  it("fails a job whose process stopped again instead of running it forever", async () => {
    sql = new SQL(":memory:");
    let now = 1_000;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => now });
    let runs = 0;
    await queue.process("demo", () => { runs += 1; });
    const job = await queue.enqueue("demo", {});
    await leaveRunning(sql, job.id, 2, now);

    now += 61_000;
    expect(await queue.runOnce()).toBe(false);
    expect(runs).toBe(0);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "failed", error: STALLED_JOB_ERROR });
    queue.close();
  });

  it("keeps a long job's heartbeat so it is not taken for stalled", async () => {
    sql = new SQL(":memory:");
    const time = manualTime(1_000);
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, now: time.now, timer: time.timer });
    let release = (): void => undefined;
    let started = false;
    await queue.process("long", () => new Promise<void>((resolve) => {
      started = true;
      release = resolve;
    }));
    const job = await queue.enqueue("long", {});
    const running = queue.runOnce();
    for (let waited = 0; !started && waited < 1_000; waited += 5) await Bun.sleep(5);

    for (let at = 11_000; at <= 91_000; at += 10_000) {
      time.advance(at);
      await Bun.sleep(5);
    }
    // A second process looking at the queue now sees a live job, not a stalled one.
    const other = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => 95_000 });
    expect(await other.runOnce()).toBe(false);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "active", attempts: 1 });

    release();
    expect(await running).toBe(true);
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "completed", attempts: 1 });
    expect(time.waiting()).toBe(0);
    other.close();
    queue.close();
  });

  it("rejects a stall timeout that is not longer than the heartbeat", () => {
    expect(() => new LocalJobQueue(new SQL(":memory:"), { heartbeatMs: 1_000, stalledAfterMs: 1_000 })).toThrow(
      "stalledAfterMs must be an integer greater than heartbeatMs",
    );
  });
});

/** A clock and timer the test moves by hand. */
function manualTime(start: number): { now: () => number; timer: ScheduleTimer; advance: (to: number) => void; waiting: () => number } {
  let now = start;
  const timers: Array<{ at: number; task: () => void; done: boolean }> = [];
  return {
    now: () => now,
    timer: {
      after: (delayMs, task) => {
        const entry = { at: now + delayMs, task, done: false };
        timers.push(entry);
        return () => { entry.done = true; };
      },
    },
    advance: (to) => {
      for (;;) {
        const due = timers.filter((entry) => !entry.done && entry.at <= to).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.done = true;
        now = due.at;
        due.task();
      }
      now = to;
    },
    waiting: () => timers.filter((entry) => !entry.done).length,
  };
}

async function scheduledJobs(database: SQL): Promise<string[]> {
  // Scheduled jobs are added without waiting; let those inserts finish.
  await Bun.sleep(5);
  const rows = await database<Array<{ id: string }>>`SELECT "id" FROM "podokit_job" ORDER BY "createdAt", "id"`;
  return rows.map((row) => row.id);
}

describe("local job schedules", () => {
  it("adds one job for each time of an interval and keeps going", async () => {
    sql = new SQL(":memory:");
    const time = manualTime(10_500);
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 60_000, now: time.now, timer: time.timer });
    await queue.schedule("nightly", "report", { scope: "all" }, { everyMs: 1_000 });
    await queue.start();
    time.advance(11_000);
    expect(await scheduledJobs(sql)).toEqual(["report:schedule:nightly:11000"]);
    time.advance(13_200);
    expect(await scheduledJobs(sql)).toEqual([
      "report:schedule:nightly:11000",
      "report:schedule:nightly:12000",
      "report:schedule:nightly:13000",
    ]);
    await expect(queue.get("report:schedule:nightly:12000")).resolves.toMatchObject({ name: "report", status: "waiting" });
    queue.close();
    expect(time.waiting()).toBe(0);
  });

  it("replaces a schedule with the same id and stops one on unschedule", async () => {
    sql = new SQL(":memory:");
    const time = manualTime(0);
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 60_000, now: time.now, timer: time.timer });
    await queue.start();
    await queue.schedule("sync", "sync", {}, { everyMs: 1_000 });
    await queue.schedule("sync", "sync", {}, { everyMs: 5_000 });
    time.advance(5_000);
    expect(await scheduledJobs(sql)).toEqual(["sync:schedule:sync:5000"]);
    await queue.unschedule("sync");
    time.advance(20_000);
    expect(await scheduledJobs(sql)).toEqual(["sync:schedule:sync:5000"]);
    queue.close();
  });

  it("reads cron expressions in the schedule's time zone, UTC by default", () => {
    const after = Date.UTC(2026, 0, 1, 0, 0);
    expect(nextScheduledTime({ cron: "0 3 * * *" }, after)).toBe(Date.UTC(2026, 0, 1, 3, 0));
    expect(nextScheduledTime({ cron: "0 3 * * *", timezone: "Asia/Seoul" }, after)).toBe(Date.UTC(2026, 0, 1, 18, 0));
    expect(nextScheduledTime({ everyMs: 60_000 }, after + 1)).toBe(after + 60_000);
  });

  it("rejects an invalid schedule before it is kept", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql);
    await expect(queue.schedule("bad", "report", {}, { cron: "61 * * * *" })).rejects.toThrow();
    await expect(queue.schedule("bad", "report", {}, { cron: "0 3 * * *", timezone: "Mars/Olympus" })).rejects.toThrow();
    await expect(queue.schedule("bad", "report", {}, { everyMs: 10 })).rejects.toThrow("at least 1000");
    await expect(queue.schedule("bad", "report", {}, { everyMs: 1_000 }, { keepCompleted: -1 })).rejects.toThrow(
      "keepCompleted must be a whole number of at least 0",
    );
    queue.close();
  });
});

/** Moves the clock to each time and runs the job the schedule added then. */
async function runScheduled(queue: LocalJobQueue, time: ReturnType<typeof manualTime>, times: number[]): Promise<void> {
  for (const at of times) {
    time.advance(at);
    // The schedule adds its job without waiting; let the insert finish.
    await Bun.sleep(1);
    expect(await queue.runOnce()).toBe(true);
  }
}

async function finishedJobs(database: SQL): Promise<string[]> {
  const rows = await database<Array<{ id: string; status: string }>>`
    SELECT "id", "status" FROM "podokit_job" ORDER BY "updatedAt", "id"
  `;
  return rows.map((row) => `${row.id} ${row.status}`);
}

describe("local job schedule cleanup", () => {
  it("keeps the newest finished jobs of a scheduled run's name up to the schedule's limits", async () => {
    sql = new SQL(":memory:");
    const time = manualTime(0);
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 60_000, now: time.now, timer: time.timer });
    await queue.process("report", (_payload, job) => {
      if (job.id.endsWith(":3000") || job.id.endsWith(":5000")) throw new Error("expected failure");
    });
    await queue.process("other", () => undefined);
    const other = await queue.enqueue("other", {});
    const adHoc = await queue.enqueue("report", {});
    while (await queue.runOnce());
    await queue.schedule("tick", "report", {}, { everyMs: 1_000 }, { keepCompleted: 2, keepFailed: 1 });
    await queue.start();
    await Bun.sleep(5);

    await runScheduled(queue, time, [1_000, 2_000, 3_000, 4_000, 5_000, 6_000]);

    // As BullMQ trims a queue: the job enqueue() added goes too, another name's stays.
    expect(await finishedJobs(sql)).toEqual([
      `${other.id} completed`,
      "report:schedule:tick:4000 completed",
      "report:schedule:tick:5000 failed",
      "report:schedule:tick:6000 completed",
    ]);
    expect(await queue.get(adHoc.id)).toBeNull();
    queue.close();
  });

  it("removes only the run itself when a limit is 0", async () => {
    sql = new SQL(":memory:");
    const time = manualTime(0);
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 60_000, now: time.now, timer: time.timer });
    await queue.process("report", (_payload, job) => {
      if (job.id.endsWith(":2000")) throw new Error("expected failure");
    });
    const adHoc = await queue.enqueue("report", {});
    while (await queue.runOnce());
    await queue.schedule("tick", "report", {}, { everyMs: 1_000 }, { keepCompleted: 0, keepFailed: 0 });
    await queue.start();
    await Bun.sleep(5);

    await runScheduled(queue, time, [1_000, 2_000, 3_000]);

    expect(await finishedJobs(sql)).toEqual([`${adHoc.id} completed`]);
    queue.close();
  });

  it("keeps 100 completed runs of a schedule by default", async () => {
    sql = new SQL(":memory:");
    const time = manualTime(0);
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 60_000, now: time.now, timer: time.timer });
    await queue.process("report", () => undefined);
    await queue.schedule("tick", "report", {}, { everyMs: 1_000 });
    await queue.start();
    await Bun.sleep(5);

    await runScheduled(queue, time, Array.from({ length: 105 }, (_, index) => (index + 1) * 1_000));

    const kept = await finishedJobs(sql);
    expect(kept).toHaveLength(100);
    expect(kept[0]).toBe("report:schedule:tick:6000 completed");
    expect(kept.at(-1)).toBe("report:schedule:tick:105000 completed");
    queue.close();
  });
});

/** A handler that holds each job until the test releases it. */
function heldJobs(): {
  handler: (payload: unknown) => Promise<void>;
  running: () => number;
  most: () => number;
  done: () => number;
  releaseAll: () => void;
} {
  const waiting: Array<() => void> = [];
  let running = 0;
  let most = 0;
  let done = 0;
  return {
    handler: () => new Promise<void>((resolve) => {
      running += 1;
      most = Math.max(most, running);
      waiting.push(() => {
        running -= 1;
        done += 1;
        resolve();
      });
    }),
    running: () => running,
    most: () => most,
    done: () => done,
    releaseAll: () => { for (const release of waiting.splice(0)) release(); },
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition() && waited < 2_000; waited += 5) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

describe("local job queue concurrency", () => {
  it("runs at most a handler's concurrency of its jobs at once", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    const held = heldJobs();
    await queue.process("render", held.handler, { concurrency: 2 });
    for (let index = 0; index < 3; index += 1) await queue.enqueue("render", { index });
    await queue.start();

    await until(() => held.running() === 2);
    await Bun.sleep(50);
    expect(held.running()).toBe(2);
    held.releaseAll();
    await until(() => held.running() === 1);
    held.releaseAll();
    await until(() => held.done() === 3);
    expect(held.most()).toBe(2);
    queue.close();
  });

  it("runs one job at a time among handlers registered without a concurrency, as before", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    const held = heldJobs();
    await queue.process("first", held.handler);
    await queue.process("second", held.handler);
    await queue.enqueue("first", {});
    await queue.enqueue("second", {});
    await queue.start();

    await until(() => held.running() === 1);
    await Bun.sleep(50);
    expect(held.running()).toBe(1);
    held.releaseAll();
    await until(() => held.done() === 1 && held.running() === 1);
    held.releaseAll();
    await until(() => held.done() === 2);
    expect(held.most()).toBe(1);
    queue.close();
  });

  it("gives a handler with a concurrency slots of its own beside the shared one", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    const held = heldJobs();
    await queue.process("own", held.handler, { concurrency: 1 });
    await queue.process("shared", held.handler);
    await queue.enqueue("own", {});
    await queue.enqueue("own", {});
    await queue.enqueue("shared", {});
    await queue.start();

    await until(() => held.running() === 2);
    await Bun.sleep(50);
    expect(held.running()).toBe(2);
    held.releaseAll();
    await until(() => held.done() === 2 && held.running() === 1);
    held.releaseAll();
    await until(() => held.done() === 3);
    queue.close();
  });

  it("rejects a concurrency that is not a whole number of at least 1", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql);
    for (const concurrency of [0, -1, 1.5, Number.NaN]) {
      expect(() => queue.process("demo", () => undefined, { concurrency })).toThrow(
        "concurrency must be a whole number of at least 1",
      );
    }
    await expect(queue.process("demo", () => undefined, { concurrency: 3 })).resolves.toBeFunction();
    queue.close();
  });
});

describe("local job queue backoff", () => {
  it("waits the same delay before every retry with a fixed backoff", async () => {
    sql = new SQL(":memory:");
    let now = 1_000;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => now });
    await queue.process("fail", () => { throw new Error("expected failure"); });
    const job = await queue.enqueue("fail", {}, { attempts: 3, backoff: { type: "fixed", delayMs: 5_000 } });

    expect(await queue.runOnce()).toBe(true);
    for (const attempts of [1, 2]) {
      now += 4_999;
      expect(await queue.runOnce()).toBe(false);
      await expect(queue.get(job.id)).resolves.toMatchObject({ status: "waiting", attempts });
      now += 1;
      expect(await queue.runOnce()).toBe(true);
    }
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "failed", attempts: 3 });
    queue.close();
  });

  it("doubles the delay after each failed attempt with an exponential backoff", async () => {
    sql = new SQL(":memory:");
    let now = 1_000;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => now });
    await queue.process("fail", () => { throw new Error("expected failure"); });
    const job = await queue.enqueue("fail", {}, { attempts: 3, backoff: { type: "exponential", delayMs: 1_000 } });

    expect(await queue.runOnce()).toBe(true);
    for (const delay of [1_000, 2_000]) {
      now += delay - 1;
      expect(await queue.runOnce()).toBe(false);
      now += 1;
      expect(await queue.runOnce()).toBe(true);
    }
    await expect(queue.get(job.id)).resolves.toMatchObject({ status: "failed", attempts: 3 });
    queue.close();
  });

  it("computes retry delays as BullMQ does", () => {
    expect([1, 2, 3, 4].map((attempts) => retryDelayMs({ type: "exponential", delayMs: 500 }, attempts)))
      .toEqual([500, 1_000, 2_000, 4_000]);
    expect(retryDelayMs({ type: "fixed", delayMs: 500 }, 4)).toBe(500);
    expect(retryDelayMs({ type: "exponential", delayMs: 0 }, 5_000)).toBe(0);
    expect(retryDelayMs({ type: "exponential", delayMs: 1_000 }, 5_000)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("rejects an unusable backoff", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql);
    await expect(queue.enqueue("demo", {}, { attempts: 2, backoff: { type: "fixed", delayMs: -1 } })).rejects.toThrow(
      "backoff delayMs must be a whole number of at least 0",
    );
    const linear = { type: "linear", delayMs: 1_000 } as unknown as BackoffOptions;
    await expect(queue.enqueue("demo", {}, { attempts: 2, backoff: linear })).rejects.toThrow("backoff type must be one of");
    queue.close();
  });
});

async function jobCount(database: SQL, name: string, status: string): Promise<number> {
  const rows = await database<Array<{ count: number }>>`
    SELECT COUNT(*) AS "count" FROM "podokit_job" WHERE "name" = ${name} AND "status" = ${status}
  `;
  return Number(rows[0]?.count ?? 0);
}

describe("local job queue retention", () => {
  it("keeps the newest 100 completed jobs enqueue() added, so get() still finds a recent one", async () => {
    sql = new SQL(":memory:");
    let now = 1_000;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => now });
    await queue.process("demo", () => undefined);
    await queue.process("other", () => undefined);
    const other = await queue.enqueue("other", {});
    const ids: string[] = [];
    for (let index = 0; index < 105; index += 1) {
      now += 1;
      ids.push((await queue.enqueue("demo", { index })).id);
    }
    while (await queue.runOnce()) now += 1;

    expect(await jobCount(sql, "demo", "completed")).toBe(100);
    await expect(queue.get(ids.at(-1) ?? "")).resolves.toMatchObject({ status: "completed" });
    expect(await queue.get(ids[4] ?? "")).toBeNull();
    await expect(queue.get(ids[5] ?? "")).resolves.toMatchObject({ status: "completed" });
    await expect(queue.get(other.id)).resolves.toMatchObject({ status: "completed" });
    queue.close();
  });

  it("applies the limits enqueue() is given, and 0 removes only the job itself", async () => {
    sql = new SQL(":memory:");
    let now = 1_000;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => now });
    await queue.process("demo", () => undefined);
    await queue.process("fail", () => { throw new Error("expected failure"); });
    const kept: JobReference[] = [];
    const failed: JobReference[] = [];
    for (let index = 0; index < 3; index += 1) {
      now += 1;
      kept.push(await queue.enqueue("demo", {}, { keepCompleted: 2 }));
      failed.push(await queue.enqueue("fail", {}, { keepFailed: 1 }));
    }
    while (await queue.runOnce()) now += 1;

    expect(await queue.get(kept[0]?.id ?? "")).toBeNull();
    await expect(queue.get(kept[2]?.id ?? "")).resolves.toMatchObject({ status: "completed" });
    expect(await jobCount(sql, "demo", "completed")).toBe(2);
    expect(await queue.get(failed[1]?.id ?? "")).toBeNull();
    await expect(queue.get(failed[2]?.id ?? "")).resolves.toMatchObject({ status: "failed", error: "expected failure" });
    expect(await jobCount(sql, "fail", "failed")).toBe(1);

    const gone = await queue.enqueue("demo", {}, { keepCompleted: 0 });
    expect(await queue.runOnce()).toBe(true);
    expect(await queue.get(gone.id)).toBeNull();
    expect(await jobCount(sql, "demo", "completed")).toBe(2);
    queue.close();
  });

  it("rejects a limit that is not a whole number of at least 0", async () => {
    sql = new SQL(":memory:");
    const queue = new LocalJobQueue(sql);
    await expect(queue.enqueue("demo", {}, { keepCompleted: -1 })).rejects.toThrow(
      "keepCompleted must be a whole number of at least 0",
    );
    await expect(queue.enqueue("demo", {}, { keepFailed: 1.5 })).rejects.toThrow(
      "keepFailed must be a whole number of at least 0",
    );
    queue.close();
  });

  it("upgrades a table an earlier version created and trims the jobs it left", async () => {
    sql = new SQL(":memory:");
    await sql`
      CREATE TABLE "podokit_job" (
        "id" text PRIMARY KEY, "name" text NOT NULL, "payload" text NOT NULL,
        "status" text NOT NULL, "attempts" integer NOT NULL, "maxAttempts" integer NOT NULL,
        "availableAt" bigint NOT NULL, "createdAt" bigint NOT NULL, "updatedAt" bigint NOT NULL,
        "error" text
      )
    `;
    for (let index = 0; index < 120; index += 1) {
      await sql`
        INSERT INTO "podokit_job" VALUES (
          ${`old-${String(index).padStart(3, "0")}`}, 'demo', '{}', 'completed', 1, 1, ${index}, ${index}, ${index}, NULL
        )
      `;
    }
    await sql`INSERT INTO "podokit_job" VALUES ('old-waiting', 'demo', '{}', 'waiting', 0, 1, 500, 500, 500, NULL)`;
    const queue = new LocalJobQueue(sql, { pollIntervalMs: 10, now: () => 1_000 });
    await queue.process("demo", () => undefined);

    expect(await queue.runOnce()).toBe(true);
    await expect(queue.get("old-waiting")).resolves.toMatchObject({ status: "completed" });
    expect(await jobCount(sql, "demo", "completed")).toBe(100);
    expect(await queue.get("old-020")).toBeNull();
    await expect(queue.get("old-021")).resolves.toMatchObject({ status: "completed" });
    // A second queue on the upgraded table leaves it as it is.
    await new LocalJobQueue(sql).initialize();
    queue.close();
  });
});
