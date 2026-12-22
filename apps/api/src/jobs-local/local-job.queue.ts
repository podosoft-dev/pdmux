import type { SQL } from "bun";
import { CronExpressionParser } from "cron-parser";
import {
  assertProcessOptions,
  assertRepeatOptions,
  type BackoffOptions,
  type EnqueueOptions,
  enqueueRetention,
  type JobHandler,
  type JobQueue,
  type JobReference,
  type JobRetention,
  jobRetention,
  type JobSnapshot,
  type JobStatus,
  type ProcessOptions,
  type RepeatOptions,
  type ScheduleOptions,
  type ScheduleRetention,
  scheduleRetention,
  type Unsubscribe,
} from "@podosoft/podokit-runtime";

interface JobRow {
  id: string;
  name: string;
  payload: string;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  availableAt: number;
  createdAt: number;
  updatedAt: number;
  error: string | null;
  /** `JobOptions` as JSON; null in rows an earlier version added. */
  options: string | null;
}

/** What a job keeps from `EnqueueOptions` for its later attempts and its end. */
interface JobOptions extends JobRetention {
  backoff?: BackoffOptions;
}

interface Registration {
  handler: JobHandler;
  /** Set when the handler has slots of its own; otherwise it uses the shared slot. */
  concurrency?: number;
}

/** A claimed job and the slot it holds until it finishes. */
interface Claim {
  row: JobRow;
  release: () => void;
}

export interface ScheduleTimer {
  /** Runs `task` once after `delayMs`; the returned function cancels it. */
  after(delayMs: number, task: () => void): () => void;
}

export interface LocalJobQueueOptions {
  pollIntervalMs?: number;
  now?: () => number;
  /** Waits for schedules and heartbeats; an unref'd setTimeout by default. */
  timer?: ScheduleTimer;
  /** How often a running job records that its process is alive (10 seconds by default). */
  heartbeatMs?: number;
  /**
   * A running job whose heartbeat stopped this long ago belonged to a process
   * that stopped (a restart, a crash, a deploy). It runs once more, then fails
   * if its process stops again (60 seconds by default, more than `heartbeatMs`).
   */
  stalledAfterMs?: number;
  /**
   * Called by `start()`; resolves once everything that registers handlers at startup
   * has done so. Until then a job whose name has no handler waits instead of failing,
   * and the jobs of registered handlers run. Without it such a job fails from the start.
   */
  handlersRegistered?: () => Promise<unknown>;
}

interface Schedule {
  id: string;
  name: string;
  payload: unknown;
  repeat: RepeatOptions;
  retention: ScheduleRetention;
  cancel?: () => void;
}

type FinishedStatus = "completed" | "failed";

// A scheduled job's deduplication key: this prefix, the schedule id, ":", and the time.
const SCHEDULE_KEY = "schedule:";

// The error a job keeps when the process running it stopped.
export const STALLED_JOB_ERROR = "The process running this job stopped before the job finished";

// The error a failed job keeps when the database refuses the text of its own.
export const UNSTORED_JOB_ERROR = "The job failed with an error text that the database does not accept";

const MAX_ERROR_LENGTH = 2_000;
// How often the database may refuse a failed job's record before the text is taken for the reason.
const ERROR_TEXT_REFUSALS = 3;

// setTimeout fires at once for a delay above 2^31 - 1 ms, so longer waits are split.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

const unrefTimer: ScheduleTimer = {
  after: (delayMs, task) => {
    const timer = setTimeout(task, delayMs);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

type ClaimableNames = { only: string[] } | { except: string[] };

function storedOptions(row: JobRow): JobOptions | undefined {
  return row.options ? JSON.parse(row.options) as JobOptions : undefined;
}

/**
 * The text of `error` as a database stores it. PostgreSQL refuses a NUL, which a
 * message quotes from what it is about: `JSON.parse("\0")` does. The cut does not
 * leave half of a character that takes two units.
 */
function storableText(error: unknown): string {
  const text = String(error instanceof Error ? error.message : error).replaceAll("\0", "");
  return text.slice(0, MAX_ERROR_LENGTH).replace(/[\uD800-\uDBFF]$/, "");
}

function reportFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Process local job failed: ${message}\n`);
}

/**
 * The wait before the attempt that follows `attemptsMade` attempts, as BullMQ
 * computes it: `delayMs`, or for `exponential` `delayMs * 2 ** (attemptsMade - 1)`.
 */
export function retryDelayMs(backoff: BackoffOptions, attemptsMade: number): number {
  if (backoff.type === "fixed" || backoff.delayMs === 0) return backoff.delayMs;
  return Math.min(Math.round(2 ** (attemptsMade - 1) * backoff.delayMs), Number.MAX_SAFE_INTEGER);
}

/** The first time after `after` (epoch milliseconds) that `repeat` adds a job. */
export function nextScheduledTime(repeat: RepeatOptions, after: number): number {
  if (repeat.everyMs !== undefined) return (Math.floor(after / repeat.everyMs) + 1) * repeat.everyMs;
  return CronExpressionParser
    .parse(repeat.cron ?? "", { currentDate: new Date(after), tz: repeat.timezone ?? "UTC" })
    .next()
    .getTime();
}

/**
 * Keeps jobs in the `podokit_job` table and runs them in this process. A handler
 * registered with a `concurrency` runs up to that many of its jobs at once; the
 * others share one slot, so they run one job at a time between them.
 */
export class LocalJobQueue implements JobQueue {
  private readonly handlers = new Map<string, Registration>();
  // Names whose handler was removed, as a module does when the API shuts down
  // before it closes the queue. Their jobs wait for another handler or process.
  private readonly stopped = new Set<string>();
  private readonly schedules = new Map<string, Schedule>();
  // Jobs running per handler with slots of its own, and in the shared slot.
  private readonly running = new Map<string, number>();
  private sharedRunning = 0;
  // Claims one at a time, so each sees the slots the previous one took.
  private claiming: Promise<unknown> = Promise.resolve();
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly scheduleTimer: ScheduleTimer;
  private readonly heartbeatMs: number;
  private readonly stalledAfterMs: number;
  private readonly handlersRegistered?: () => Promise<unknown>;
  // More handlers may come: the app is still starting.
  private awaitingHandlers: boolean;
  // The jobs this process runs, or has run and not recorded yet.
  private readonly held = new Set<string>();
  private lastStalledCheck = Number.NEGATIVE_INFINITY;
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
  private closed = false;
  private initialized?: Promise<void>;

  constructor(
    private readonly sql: SQL,
    options: LocalJobQueueOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    if (!Number.isSafeInteger(this.pollIntervalMs) || this.pollIntervalMs < 10) {
      throw new Error("pollIntervalMs must be an integer of at least 10");
    }
    this.now = options.now ?? Date.now;
    this.scheduleTimer = options.timer ?? unrefTimer;
    this.heartbeatMs = options.heartbeatMs ?? 10_000;
    this.stalledAfterMs = options.stalledAfterMs ?? 60_000;
    this.handlersRegistered = options.handlersRegistered;
    this.awaitingHandlers = options.handlersRegistered !== undefined;
    if (!Number.isSafeInteger(this.heartbeatMs) || this.heartbeatMs < 10) {
      throw new Error("heartbeatMs must be an integer of at least 10");
    }
    if (!Number.isSafeInteger(this.stalledAfterMs) || this.stalledAfterMs <= this.heartbeatMs) {
      throw new Error("stalledAfterMs must be an integer greater than heartbeatMs");
    }
  }

  initialize(): Promise<void> {
    if (!this.initialized) {
      const attempt = this.createTables();
      this.initialized = attempt;
      // Forget a failed attempt so the next call retries instead of replaying the failure.
      void attempt.catch(() => {
        if (this.initialized === attempt) this.initialized = undefined;
      });
    }
    return this.initialized;
  }

  /** Creates the table, then polls for jobs. Rejects while the database is unreachable. */
  async start(): Promise<void> {
    if (this.started) return;
    await this.initialize();
    this.started = true;
    this.closed = false;
    // When it rejects the app does not start, and what waits is left to the next process.
    void this.handlersRegistered?.().then(() => { this.awaitingHandlers = false; }, () => undefined);
    this.poll(0);
    for (const schedule of this.schedules.values()) this.arm(schedule);
  }

  /**
   * Adds a job. Enqueue after a transaction has ended, so that the job does not start
   * before what it needs is stored.
   *
   * On PostgreSQL a job is never part of a transaction. On SQLite one that is added in
   * the callback of `database.sql.begin()` is: it starts after the commit, and is gone
   * after a rollback. Do not await this inside a transaction of another connection,
   * such as TypeORM's: the two would wait for each other until this fails.
   */
  async enqueue(
    name: string,
    payload: unknown,
    options: EnqueueOptions = {},
  ): Promise<JobReference> {
    await this.initialize();
    const encoded = JSON.stringify(payload);
    if (encoded === undefined) throw new Error("Job payload must be JSON serializable");
    const now = this.now();
    const id = options.deduplicationKey
      ? `${name}:${options.deduplicationKey}`
      : crypto.randomUUID();
    const attempts = options.attempts ?? 1;
    const delayMs = options.delayMs ?? 0;
    if (!Number.isSafeInteger(attempts) || attempts < 1) {
      throw new Error("attempts must be a positive integer");
    }
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
      throw new Error("delayMs must be a non-negative integer");
    }
    const stored: JobOptions = {
      ...enqueueRetention(options),
      ...(options.backoff === undefined
        ? {}
        : { backoff: { type: options.backoff.type, delayMs: options.backoff.delayMs } }),
    };
    await this.sql`
      INSERT INTO "podokit_job" (
        "id", "name", "payload", "status", "attempts", "maxAttempts",
        "availableAt", "createdAt", "updatedAt", "error", "options"
      ) VALUES (
        ${id}, ${name}, ${encoded}, 'waiting', 0, ${attempts},
        ${now + delayMs}, ${now}, ${now}, NULL, ${JSON.stringify(stored)}
      )
      ON CONFLICT ("id") DO NOTHING
    `;
    return { id, name };
  }

  async get(id: string): Promise<JobSnapshot | null> {
    await this.initialize();
    const rows = await this.sql<JobRow[]>`
      SELECT "id", "name", "payload", "status", "attempts", "maxAttempts",
             "availableAt", "createdAt", "updatedAt", "error", "options"
      FROM "podokit_job" WHERE "id" = ${id}
    `;
    const row = rows[0];
    return row ? this.snapshot(row) : null;
  }

  /** The returned function removes the handler; jobs of its name then wait in the queue, as with BullMQ. */
  process(name: string, handler: JobHandler, options: ProcessOptions = {}): Promise<Unsubscribe> {
    assertProcessOptions(options);
    if (this.handlers.has(name)) throw new Error(`A handler is already registered for job ${name}`);
    const registration: Registration = {
      handler,
      ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    };
    this.handlers.set(name, registration);
    this.stopped.delete(name);
    return Promise.resolve(() => {
      if (this.handlers.get(name) !== registration) return;
      this.handlers.delete(name);
      this.stopped.add(name);
    });
  }

  async schedule(
    id: string,
    name: string,
    payload: unknown,
    repeat: RepeatOptions,
    options?: ScheduleOptions,
  ): Promise<void> {
    assertRepeatOptions(repeat);
    const retention = scheduleRetention(options);
    // Rejects an invalid cron expression or time zone now rather than at the first run.
    nextScheduledTime(repeat, this.now());
    if (JSON.stringify(payload) === undefined) throw new Error("Job payload must be JSON serializable");
    this.schedules.get(id)?.cancel?.();
    const schedule: Schedule = { id, name, payload, repeat, retention };
    this.schedules.set(id, schedule);
    if (this.started) this.arm(schedule);
  }

  async unschedule(id: string): Promise<void> {
    this.schedules.get(id)?.cancel?.();
    this.schedules.delete(id);
  }

  /**
   * Claims the oldest due job that has a free slot, runs it, and resolves
   * whether there was one. The poll loop claims the same way, without waiting
   * for the jobs, until every slot is taken.
   */
  async runOnce(): Promise<boolean> {
    await this.prepareClaims();
    const claim = await this.claim();
    if (!claim) return false;
    await this.execute(claim);
    return true;
  }

  private async prepareClaims(): Promise<void> {
    await this.initialize();
    const now = this.now();
    if (now - this.lastStalledCheck >= this.heartbeatMs) {
      this.lastStalledCheck = now;
      await this.recoverStalled(now);
    }
  }

  /** Starts due jobs while their handlers have free slots. */
  private async dispatch(): Promise<void> {
    await this.prepareClaims();
    while (this.started) {
      const claim = await this.claim();
      if (!claim) return;
      void this.execute(claim).catch(reportFailure);
    }
  }

  private claim(): Promise<Claim | undefined> {
    const next = this.claiming.then(() => this.claimNext());
    this.claiming = next.catch(() => undefined);
    return next;
  }

  private async claimNext(): Promise<Claim | undefined> {
    // close() removes the handlers, and a job without one would be recorded as failed.
    if (this.closed) return undefined;
    const names = this.claimableNames();
    if (!names) return undefined;
    const now = this.now();
    const rows = await this.sql<JobRow[]>`
      UPDATE "podokit_job"
      SET "status" = 'active', "attempts" = "attempts" + 1, "updatedAt" = ${now}
      WHERE "id" = (
        SELECT "id" FROM "podokit_job"
        WHERE "status" = 'waiting' AND "availableAt" <= ${now} ${this.nameFilter(names)}
        ORDER BY "createdAt" ASC LIMIT 1
      ) AND "status" = 'waiting'
      RETURNING "id", "name", "payload", "status", "attempts", "maxAttempts",
                "availableAt", "createdAt", "updatedAt", "error", "options"
    `;
    const row = rows[0];
    if (!row) return undefined;
    const freeSlot = this.takeSlot(row.name);
    this.held.add(row.id);
    return {
      row,
      release: () => {
        this.held.delete(row.id);
        freeSlot();
      },
    };
  }

  /**
   * The job names with a free slot: those of handlers with slots of their own
   * that are not all taken and, while the shared slot is free, every other
   * name, jobs that never had a handler included. While the app may still
   * register handlers, only the names that have one. `null` when there is none.
   */
  private claimableNames(): ClaimableNames | null {
    const free: string[] = [];
    const full = [...this.stopped];
    for (const [name, { concurrency }] of this.handlers) {
      if (concurrency === undefined) {
        if (this.awaitingHandlers && this.sharedRunning === 0) free.push(name);
        continue;
      }
      if ((this.running.get(name) ?? 0) < concurrency) free.push(name);
      else full.push(name);
    }
    if (this.sharedRunning === 0 && !this.awaitingHandlers) return { except: full };
    return free.length > 0 ? { only: free } : null;
  }

  private nameFilter(names: ClaimableNames): SQL.Query<unknown> {
    if ("only" in names) return this.sql`AND "name" IN ${this.sql(names.only)}`;
    if (names.except.length > 0) return this.sql`AND "name" NOT IN ${this.sql(names.except)}`;
    return this.sql``;
  }

  /** Takes the slot a job named `name` runs in; the returned function frees it. */
  private takeSlot(name: string): () => void {
    if (this.handlers.get(name)?.concurrency === undefined) {
      this.sharedRunning += 1;
      return () => { this.sharedRunning -= 1; };
    }
    this.running.set(name, (this.running.get(name) ?? 0) + 1);
    return () => {
      const left = (this.running.get(name) ?? 1) - 1;
      if (left > 0) this.running.set(name, left);
      else this.running.delete(name);
    };
  }

  /** Runs a claimed job, records how it ended, and frees its slot. */
  private async execute({ row, release }: Claim): Promise<void> {
    const stopHeartbeat = this.heartbeat(row.id);
    try {
      // The handler was removed, or the queue closed, while the claim waited for the database.
      if (!this.handlers.has(row.name) && (this.closed || this.stopped.has(row.name))) return await this.giveBack(row);
      let failure: { error: unknown } | undefined;
      try {
        const registration = this.handlers.get(row.name);
        if (!registration) throw new Error(`No handler is registered for job ${row.name}`);
        await registration.handler(JSON.parse(row.payload) as unknown, { id: row.id, name: row.name });
      } catch (error) {
        failure = { error };
      }
      await (failure ? this.fail(row, failure.error) : this.complete(row));
    } finally {
      stopHeartbeat();
      release();
    }
  }

  /**
   * Returns a claimed job that was not started to the queue, for the next process.
   * When this cannot be stored, the job is one that a stopped process left running.
   */
  private async giveBack(row: JobRow): Promise<void> {
    await this.sql`
      UPDATE "podokit_job"
      SET "status" = 'waiting', "attempts" = "attempts" - 1, "updatedAt" = ${this.now()}
      WHERE "id" = ${row.id} AND "status" = 'active' AND "attempts" = ${row.attempts}
    `;
  }

  /**
   * Stores how a job ended, again until that works: the handler has done its work,
   * so a refused write must not make it run a second time. The job keeps its slot
   * and its heartbeat meanwhile. Once the queue is closed this gives up, and the
   * job is one that a stopped process left running.
   *
   * `store` may have gone through although its answer was lost, so its UPDATE names
   * the attempt: it then leaves a job alone that has been claimed again since. It
   * gets the number of refusals so far, because it must in the end store something
   * that the database accepts.
   */
  private async record(row: JobRow, store: (refusals: number) => Promise<void>): Promise<void> {
    for (let refusals = 0; ; refusals += 1) {
      try {
        await store(refusals);
        return;
      } catch (error) {
        if (this.closed) throw error;
        if (refusals === 0) {
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(`Record the end of job failed, trying again: ${row.id} ${message}\n`);
        }
      }
      const delay = Math.min(this.pollIntervalMs * 2 ** refusals, this.heartbeatMs);
      await new Promise<void>((resolve) => void this.scheduleTimer.after(delay, resolve));
    }
  }

  private complete(row: JobRow): Promise<void> {
    const completedAt = this.now();
    return this.record(row, async () => {
      await this.sql`
        UPDATE "podokit_job"
        SET "status" = 'completed', "updatedAt" = ${completedAt}, "error" = NULL
        WHERE "id" = ${row.id} AND "attempts" = ${row.attempts}
      `;
      await this.removeFinished(row, "completed");
    });
  }

  /**
   * Returns the jobs a stopped process left running to the queue, as BullMQ
   * does with stalled jobs. The interrupted run counts as an attempt and one
   * more run is allowed, so a job whose process stops every time it runs
   * (for example one that exhausts memory) fails instead of looping. A job this
   * process holds is not one of them, even when its heartbeats could not be stored.
   */
  private async recoverStalled(now: number): Promise<void> {
    const held = [...this.held];
    const notHeld = held.length > 0 ? this.sql`AND "id" NOT IN ${this.sql(held)}` : this.sql``;
    const rows = await this.sql<JobRow[]>`
      UPDATE "podokit_job"
      SET "status" = CASE WHEN "attempts" <= "maxAttempts" THEN 'waiting' ELSE 'failed' END,
          "availableAt" = ${now}, "updatedAt" = ${now}, "error" = ${STALLED_JOB_ERROR}
      WHERE "status" = 'active' AND "updatedAt" < ${now - this.stalledAfterMs} ${notHeld}
      RETURNING "id", "name", "payload", "status", "attempts", "maxAttempts",
                "availableAt", "createdAt", "updatedAt", "error", "options"
    `;
    for (const row of rows) {
      process.stderr.write(`Recovered stalled job ${row.id} (${row.name}): ${row.status}\n`);
      if (row.status === "failed") await this.removeFinished(row, "failed");
    }
  }

  /** Keeps a running job's `updatedAt` recent so it is not taken for stalled. */
  private heartbeat(id: string): () => void {
    let stopped = false;
    let cancel = (): void => undefined;
    const beat = (): void => {
      cancel = this.scheduleTimer.after(this.heartbeatMs, () => {
        if (stopped) return;
        void this.sql`
          UPDATE "podokit_job" SET "updatedAt" = ${this.now()}
          WHERE "id" = ${id} AND "status" = 'active'
        `.catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(`Record job heartbeat failed: ${id} ${message}\n`);
        });
        beat();
      });
    };
    beat();
    return () => {
      stopped = true;
      cancel();
    };
  }

  close(): void {
    this.started = false;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const schedule of this.schedules.values()) schedule.cancel?.();
    this.handlers.clear();
  }

  /**
   * Adds the schedule's next job when its time comes. The job id names the
   * schedule and the time, so a job is added once for each time.
   */
  private arm(schedule: Schedule, after = this.now()): void {
    const at = nextScheduledTime(schedule.repeat, after);
    schedule.cancel = this.waitUntil(at, () => {
      if (!this.started || this.schedules.get(schedule.id) !== schedule) return;
      void this.enqueue(schedule.name, schedule.payload, {
        deduplicationKey: `${SCHEDULE_KEY}${schedule.id}:${at}`,
        ...schedule.retention,
      })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(`Add scheduled job failed: ${schedule.id} ${message}\n`);
        });
      this.arm(schedule, Math.max(this.now(), at));
    });
  }

  private waitUntil(at: number, task: () => void): () => void {
    let cancel = (): void => undefined;
    const step = (): void => {
      const delay = at - this.now();
      if (delay <= 0) {
        task();
        return;
      }
      cancel = this.scheduleTimer.after(Math.min(delay, MAX_TIMER_DELAY_MS), step);
    };
    cancel = this.scheduleTimer.after(Math.max(0, Math.min(at - this.now(), MAX_TIMER_DELAY_MS)), step);
    return () => cancel();
  }

  private async createTables(): Promise<void> {
    await this.sql`
      CREATE TABLE IF NOT EXISTS "podokit_job" (
        "id" text PRIMARY KEY,
        "name" text NOT NULL,
        "payload" text NOT NULL,
        "status" text NOT NULL,
        "attempts" integer NOT NULL,
        "maxAttempts" integer NOT NULL,
        "availableAt" bigint NOT NULL,
        "createdAt" bigint NOT NULL,
        "updatedAt" bigint NOT NULL,
        "error" text,
        "options" text
      )
    `;
    await this.addOptionsColumn();
    await this.sql`
      CREATE INDEX IF NOT EXISTS "podokit_job_pending"
      ON "podokit_job" ("status", "availableAt", "createdAt")
    `;
    await this.sql`
      CREATE INDEX IF NOT EXISTS "podokit_job_finished"
      ON "podokit_job" ("name", "status", "updatedAt")
    `;
  }

  /** Adds the `options` column to a table that an earlier version created. */
  private async addOptionsColumn(): Promise<void> {
    if (await this.hasOptionsColumn()) return;
    try {
      await this.sql`ALTER TABLE "podokit_job" ADD COLUMN "options" text`;
    } catch (error) {
      // Another process may have added it in the meantime.
      if (!await this.hasOptionsColumn()) throw error;
    }
  }

  private async hasOptionsColumn(): Promise<boolean> {
    try {
      // Qualified, because SQLite reads an unknown double-quoted name as a string.
      await this.sql`SELECT "podokit_job"."options" FROM "podokit_job" WHERE 1 = 0`;
      return true;
    } catch {
      return false;
    }
  }

  /** The schedule whose job id `row` has, while that schedule is kept. */
  private scheduleOf(row: JobRow): Schedule | undefined {
    for (const schedule of this.schedules.values()) {
      const prefix = `${schedule.name}:${SCHEDULE_KEY}${schedule.id}:`;
      if (schedule.name === row.name && row.id.startsWith(prefix) && /^\d+$/.test(row.id.slice(prefix.length))) {
        return schedule;
      }
    }
    return undefined;
  }

  /**
   * A job's finished-job limits. Rows an earlier version added have none and
   * take their schedule's or the defaults.
   */
  private retentionOf(row: JobRow): JobRetention {
    const stored = storedOptions(row);
    if (stored) return { keepCompleted: stored.keepCompleted, keepFailed: stored.keepFailed };
    return this.scheduleOf(row)?.retention ?? jobRetention();
  }

  /**
   * After a job finishes, keeps the newest finished jobs of its name up to the
   * job's limit, as BullMQ trims a queue, or removes only the job when the
   * limit is 0.
   */
  private async removeFinished(row: JobRow, status: FinishedStatus): Promise<void> {
    const retention = this.retentionOf(row);
    const keep = status === "completed" ? retention.keepCompleted : retention.keepFailed;
    if (keep === 0) {
      await this.sql`DELETE FROM "podokit_job" WHERE "id" = ${row.id}`;
      return;
    }
    await this.sql`
      DELETE FROM "podokit_job"
      WHERE "name" = ${row.name} AND "status" = ${status} AND "id" NOT IN (
        SELECT "id" FROM "podokit_job"
        WHERE "name" = ${row.name} AND "status" = ${status}
        ORDER BY "updatedAt" DESC, "id" DESC
        LIMIT ${keep}
      )
    `;
  }

  private poll(delay: number): void {
    if (!this.started) return;
    this.timer = setTimeout(() => {
      void this.dispatch()
        .catch(reportFailure)
        .finally(() => this.poll(this.pollIntervalMs));
    }, delay);
    this.timer.unref?.();
  }

  private fail(row: JobRow, error: unknown): Promise<void> {
    const failedAt = this.now();
    const message = storableText(error);
    const retry = row.attempts < row.maxAttempts;
    const availableAt = retry ? this.retryAt(row, failedAt) : failedAt;
    const store = async (text: string): Promise<void> => {
      await this.sql`
        UPDATE "podokit_job"
        SET "status" = ${retry ? "waiting" : "failed"},
            "availableAt" = ${availableAt},
            "updatedAt" = ${failedAt},
            "error" = ${text}
        WHERE "id" = ${row.id} AND "attempts" = ${row.attempts}
      `;
    };
    return this.record(row, async (refusals) => {
      // A database that cannot be reached refuses both, so an outage does not cost the text.
      if (refusals < ERROR_TEXT_REFUSALS) await store(message);
      else await store(message).catch(() => store(UNSTORED_JOB_ERROR));
      if (!retry) await this.removeFinished(row, "failed");
    });
  }

  /**
   * When a failed job may run again: after its backoff, or without one at the
   * next poll.
   */
  private retryAt(row: JobRow, failedAt: number): number {
    const backoff = storedOptions(row)?.backoff;
    const delay = backoff ? retryDelayMs(backoff, row.attempts) : this.pollIntervalMs;
    return Math.min(failedAt + delay, Number.MAX_SAFE_INTEGER);
  }

  private snapshot(row: JobRow): JobSnapshot {
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      attempts: row.attempts,
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      ...(row.error ? { error: row.error } : {}),
    };
  }
}
