import { afterEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import type { BackoffOptions, JobReference } from "@podosoft/podokit-runtime";
import { LocalJobQueue, nextScheduledTime, retryDelayMs, STALLED_JOB_ERROR, type ScheduleTimer } from "./local-job.queue";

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
