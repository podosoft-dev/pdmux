import type { Queue } from "bullmq";
import { STALE_HOSTS_CRON, STALE_HOSTS_JOB, STALE_HOSTS_QUEUE } from "../hosts/stale-hosts.queue";
import { METRICS_PRUNE_CRON, METRICS_PRUNE_JOB, METRICS_QUEUE } from "../metrics/metrics.queue";

/**
 * The repeats pdmux's own job provider added before maintenance moved onto PodoKit's
 * `JobQueue.schedule`: `Queue.add(job, {}, { repeat: { pattern }, jobId: job })`.
 *
 * ⚠ BULLMQ KEEPS THOSE UNDER A DIFFERENT KEY THAN A JOB SCHEDULER, so after an upgrade
 * both would fire — every sweep and every prune twice. Both are idempotent, so that is
 * waste rather than damage, but nothing else would ever remove the old ones.
 */
export const LEGACY_MAINTENANCE_REPEATS = [
  { queue: STALE_HOSTS_QUEUE, job: STALE_HOSTS_JOB, cron: STALE_HOSTS_CRON },
  { queue: METRICS_QUEUE, job: METRICS_PRUNE_JOB, cron: METRICS_PRUNE_CRON },
] as const;

export type LegacyRepeatQueue = Pick<Queue, "removeRepeatable" | "close">;

/** Removes the legacy repeats; how many there were. A Redis without them is a no-op. */
export async function removeLegacyMaintenanceRepeats(open: (queue: string) => LegacyRepeatQueue): Promise<number> {
  let removed = 0;
  for (const { queue: name, job, cron } of LEGACY_MAINTENANCE_REPEATS) {
    const queue = open(name);
    try {
      if (await queue.removeRepeatable(job, { pattern: cron }, job)) removed += 1;
    } finally {
      await queue.close().catch(() => undefined);
    }
  }
  return removed;
}
