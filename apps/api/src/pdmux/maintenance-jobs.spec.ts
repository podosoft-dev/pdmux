import { afterEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import type { JobQueue, RepeatOptions, ScheduleOptions } from "@podosoft/podokit-runtime";
import { LocalJobQueue } from "../jobs-local/local-job.queue";
import { startMaintenance, type MaintenanceJob } from "./maintenance-jobs";

const DAY_MS = 24 * 60 * 60_000;

let sql: SQL | null = null;
let queue: LocalJobQueue | null = null;
afterEach(async () => {
  queue?.close();
  queue = null;
  await sql?.close();
  sql = null;
});

function sweep(runs: string[]): MaintenanceJob {
  return { id: "remove-stale-hosts", name: "stale-hosts", cron: "43 4 * * *", intervalMs: DAY_MS, run: async () => { runs.push("sweep"); } };
}

describe("[TC-PDDESKTOP-003] maintenance on the desktop's local job queue", () => {
  it("runs a daily job soon after the start instead of at its time of day", async () => {
    // The desktop shell rarely stays open for 24 hours; waiting for 04:43 meant the
    // daily stale-host sweep never ran there at all.
    sql = new SQL(":memory:");
    queue = new LocalJobQueue(sql, { pollIntervalMs: 10 });
    await queue.start();
    const runs: string[] = [];
    const stops = await startMaintenance(queue, [sweep(runs)], { runsHere: true, firstRunDelayMs: 5 });
    for (let tries = 0; tries < 100 && runs.length === 0; tries += 1) await Bun.sleep(10);
    expect(runs).toEqual(["sweep"]);
    for (const stop of stops) await stop();
  });
});

describe("[TC-PDHOST-035] maintenance schedules on PodoKit's job queue", () => {
  type Scheduled = { id: string; name: string; repeat: RepeatOptions; options?: ScheduleOptions };

  function recordingQueue(): { queue: JobQueue; scheduled: Scheduled[]; processed: string[]; enqueued: string[] } {
    const scheduled: Scheduled[] = [];
    const processed: string[] = [];
    const enqueued: string[] = [];
    const queue: JobQueue = {
      enqueue: async (name) => { enqueued.push(name); return { id: name, name }; },
      get: async () => null,
      process: async (name) => { processed.push(name); return () => undefined; },
      schedule: async (id, name, _payload, repeat, options) => { scheduled.push({ id, name, repeat, ...(options ? { options } : {}) }); },
      unschedule: async () => undefined,
      close: () => undefined,
    };
    return { queue, scheduled, processed, enqueued };
  }

  it("schedules each job under a fixed id on the queue the worker consumes, and leaves the running to the worker", async () => {
    const { queue, scheduled, processed, enqueued } = recordingQueue();
    const stops = await startMaintenance(queue, [
      sweep([]),
      { id: "prune-metric-samples", name: "metrics-retention", cron: "17 * * * *", intervalMs: 60 * 60_000, run: async () => undefined },
    ], { runsHere: false, firstRunDelayMs: 0 });
    await Bun.sleep(5);
    expect(scheduled).toEqual([
      { id: "remove-stale-hosts", name: "stale-hosts", repeat: { cron: "43 4 * * *" }, options: { keepCompleted: 0, keepFailed: 20 } },
      { id: "prune-metric-samples", name: "metrics-retention", repeat: { cron: "17 * * * *" }, options: { keepCompleted: 0, keepFailed: 20 } },
    ]);
    // With BullMQ the worker process runs these; the API only schedules them.
    expect(processed).toEqual([]);
    expect(enqueued).toEqual([]);
    expect(stops).toEqual([]);
  });

  it("handles and catches up the jobs itself where there is no worker process", async () => {
    const { queue, processed, enqueued } = recordingQueue();
    const stops = await startMaintenance(queue, [sweep([])], { runsHere: true, firstRunDelayMs: 1 });
    await Bun.sleep(10);
    expect(processed).toEqual(["stale-hosts"]);
    expect(enqueued).toEqual(["stale-hosts"]);
    for (const stop of stops) await stop();
  });
});
