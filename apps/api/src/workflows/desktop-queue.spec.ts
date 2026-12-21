import { afterEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { LocalJobQueue } from "../jobs-local/local-job.queue";
import { registerNotifierJobs } from "../notify/notifier.module";
import type { NotifyService } from "../notify/notify-service";
import { TELEGRAM_POLL_JOB, type TelegramUpdates } from "../notify/notify-telegram";
import { FLOW_STEP_JOB } from "./workflow-engine";

/** The steps of a workflow on the queue of an installation without Redis: the desktop's, in one process and one SQLite file. */
let sql: SQL | null = null;
let queue: LocalJobQueue | null = null;
afterEach(async () => {
  queue?.close();
  queue = null;
  await sql?.close();
  sql = null;
});

/** Waits up to two seconds for something the queue does on its own time; it looks every 10 ms here. */
async function until(done: () => boolean): Promise<void> {
  for (let waited = 0; !done() && waited < 2_000; waited += 10) await Bun.sleep(10);
}

describe("workflow steps on the desktop's job queue", () => {
  it("[TC-PDAUTO-488] run while the Telegram reader waits for an answer", async () => {
    sql = new SQL(":memory:");
    queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    let answer = (): void => undefined;
    const waiting = new Promise<void>((resolve) => { answer = resolve; });
    let polls = 0;
    const telegram = { pollOnce: () => { polls += 1; return waiting; } } as unknown as TelegramUpdates;
    await registerNotifierJobs(queue, {} as NotifyService, telegram, []);
    const steps: unknown[] = [];
    await queue.process(FLOW_STEP_JOB, (payload) => { steps.push(payload); });
    const poll = await queue.enqueue(TELEGRAM_POLL_JOB, {});
    await queue.start();
    await until(() => polls > 0);
    const step = await queue.enqueue(FLOW_STEP_JOB, { step: "one" });
    await until(() => steps.length > 0);
    const during = (await queue.get(poll.id))?.status;
    answer();
    expect(steps).toEqual([{ step: "one" }]);
    expect(during).toBe("active");
    expect(step.id).not.toBe(poll.id);
  });

  it("[TC-PDAUTO-551] run once when storing that a step has ended fails", async () => {
    const database = new SQL(":memory:");
    sql = database;
    let failures = 0;
    // The first statement that would mark a job as completed is refused, as one is whose connection has just gone.
    const flaky = new Proxy(database, {
      apply: (target, thisArg, args: unknown[]) => {
        const text = Array.isArray(args[0]) ? args[0].join("?") : "";
        if (failures === 0 && text.includes("UPDATE") && text.includes("'completed'")) {
          failures += 1;
          return Promise.reject(new Error("the write was refused"));
        }
        return Reflect.apply(target, thisArg, args);
      },
    });
    queue = new LocalJobQueue(flaky, { pollIntervalMs: 10, heartbeatMs: 20, stalledAfterMs: 100 });
    let runs = 0;
    await queue.process(FLOW_STEP_JOB, () => { runs += 1; });
    const job = await queue.enqueue(FLOW_STEP_JOB, {}, { attempts: 3, backoff: { type: "fixed", delayMs: 10 } });
    await queue.start();
    await until(() => failures > 0);
    // Several times what the queue takes to call a job stalled, or to try one again.
    await Bun.sleep(600);
    expect(failures).toBe(1);
    expect(runs).toBe(1);
    expect(await queue.get(job.id)).toMatchObject({ status: "completed", attempts: 1 });
  });
});
