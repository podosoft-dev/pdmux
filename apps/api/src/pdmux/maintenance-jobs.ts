import type { JobQueue, Unsubscribe } from "@podosoft/podokit-runtime";

/**
 * A maintenance job on PodoKit's job queue. `name` is also the BullMQ queue the
 * worker process consumes (`worker.extensions.ts`), which is why it keeps the queue
 * names the schedules had before they moved onto `JobQueue.schedule`.
 */
export interface MaintenanceJob {
  /** The schedule's id: fixed, so a restart replaces the schedule instead of adding one. */
  id: string;
  name: string;
  cron: string;
  /** How often the cron fires, for the catch-up run below. */
  intervalMs: number;
  run(): Promise<unknown>;
}

export interface MaintenanceOptions {
  /**
   * Whether this process runs the jobs. With BullMQ the worker process does, so the
   * deletes never share a thread with an API request relaying terminal bytes; the
   * local queue has no worker process and runs them here.
   */
  runsHere: boolean;
  /**
   * When a job that runs here first runs after the start. The cron alone is not enough:
   * the desktop shell rarely stays open for a whole day, and a daily job that waited for
   * its time of day after every start never ran.
   */
  firstRunDelayMs?: number;
}

const DEFAULT_FIRST_RUN_DELAY_MS = 60_000;

/**
 * Schedules pdmux's maintenance on the job queue and, where this process runs the
 * jobs, handles them and runs each once soon after the start. Returns what stops it.
 * Scheduling never waits for the backend: the queue applies its schedules when its
 * connection is (re)established, which also restores them after Redis lost its data.
 */
export async function startMaintenance(queue: JobQueue, jobs: readonly MaintenanceJob[], options: MaintenanceOptions): Promise<Unsubscribe[]> {
  const stops: Unsubscribe[] = [];
  const firstRunDelayMs = Math.max(0, options.firstRunDelayMs ?? DEFAULT_FIRST_RUN_DELAY_MS);
  for (const job of jobs) {
    if (options.runsHere) {
      stops.push(await queue.process(job.name, async () => {
        await job.run();
      }));
      const timer = setTimeout(() => {
        void queue.enqueue(job.name, {}).catch(() => undefined);
      }, Math.min(firstRunDelayMs, job.intervalMs));
      timer.unref?.();
      stops.push(() => clearTimeout(timer));
    }
    await queue.schedule(job.id, job.name, {}, { cron: job.cron }, { keepCompleted: 0, keepFailed: 20 });
  }
  return stops;
}
