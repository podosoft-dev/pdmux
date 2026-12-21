import { describe, expect, test } from "bun:test";
import type { JobHandler, JobQueue, ProcessOptions } from "@podosoft/podokit-runtime";
import { registerNotifierJobs } from "./notifier.module";
import { DELIVER_JOB, type NotifyService } from "./notify-service";
import { TELEGRAM_POLL_JOB, type TelegramUpdates } from "./notify-telegram";

interface Registered {
  handler: JobHandler;
  options: ProcessOptions;
}

/**
 * Enforces what the local job queue enforces: handlers registered without a
 * `concurrency` run one job at a time between them, and a handler with one has
 * slots of its own.
 */
class SlotQueue {
  readonly handlers = new Map<string, Registered>();
  private sharedBusy = false;
  private readonly busy = new Map<string, number>();

  readonly queue = {
    process: async (name: string, handler: JobHandler, options: ProcessOptions = {}) => {
      this.handlers.set(name, { handler, options });
      return () => void this.handlers.delete(name);
    },
    schedule: async () => undefined,
  } as unknown as JobQueue;

  /** Starts a job when its slot is free; returns whether it started. */
  start(name: string, payload: unknown = null): boolean {
    const registered = this.handlers.get(name);
    if (!registered) throw new Error(`no handler for ${name}`);
    const own = registered.options.concurrency;
    if (own === undefined ? this.sharedBusy : (this.busy.get(name) ?? 0) >= own) return false;
    if (own === undefined) this.sharedBusy = true;
    else this.busy.set(name, (this.busy.get(name) ?? 0) + 1);
    void Promise.resolve(registered.handler(payload, { id: name, name })).finally(() => {
      if (own === undefined) this.sharedBusy = false;
      else this.busy.set(name, (this.busy.get(name) ?? 1) - 1);
    });
    return true;
  }
}

async function registered(service: Partial<NotifyService>, telegram: Partial<TelegramUpdates>): Promise<SlotQueue> {
  const jobs = new SlotQueue();
  // An application job registered the usual way, without a slot of its own.
  await jobs.queue.process("app.report", async () => undefined);
  await registerNotifierJobs(jobs.queue, service as NotifyService, telegram as TelegramUpdates, []);
  return jobs;
}

describe("the notifier's job slots", () => {
  test("another job starts while the Telegram update reader waits on a long poll", async () => {
    let endPoll = (): void => undefined;
    const polling = new Promise<void>((resolve) => { endPoll = resolve; });
    let polls = 0;
    const jobs = await registered({}, { pollOnce: () => { polls += 1; return polling; } });

    expect(jobs.start(TELEGRAM_POLL_JOB)).toBe(true);
    expect(polls).toBe(1);
    // The poll is still waiting: the application's job starts, and a second poll waits for the first.
    expect(jobs.start("app.report")).toBe(true);
    expect(jobs.start(TELEGRAM_POLL_JOB)).toBe(false);
    endPoll();
  });

  test("another job starts while a delivery waits for its timeout", async () => {
    let endDelivery = (): void => undefined;
    const waiting = new Promise<void>((resolve) => { endDelivery = resolve; });
    const jobs = await registered({ deliver: () => waiting }, {});

    expect(jobs.start(DELIVER_JOB, { id: "d1" })).toBe(true);
    // The application's job starts, and a second delivery waits for the first.
    expect(jobs.start("app.report")).toBe(true);
    expect(jobs.start(DELIVER_JOB, { id: "d2" })).toBe(false);
    endDelivery();
  });
});
