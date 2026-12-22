import type { Queue } from "bullmq";

/**
 * BullMQ 5 stored these repeats under the keys returned by getJobSchedulers()
 * after Queue.add(name, {}, { repeat: { pattern }, jobId: name }). Keep the
 * original keys even if a future schedule changes its time or job id.
 * The new schedulers use the job names, so removing them by name would stop
 * maintenance instead of clearing the duplicates.
 */
const LEGACY_MAINTENANCE_REPEATS = [
  // remove-stale-hosts, 43 4 * * *
  { queue: "stale-hosts", key: "626608bfb4994a38b7ebe614b59564a2" },
  // prune-metric-samples, 17 * * * *
  { queue: "metrics-retention", key: "d8a87c45f0376a7d58dfc56701567794" },
] as const;

export type LegacyRepeatQueue = Pick<Queue, "removeJobScheduler" | "close">;

/** Removes the legacy repeats; how many there were. A Redis without them is a no-op. */
export async function removeLegacyMaintenanceRepeats(open: (queue: string) => LegacyRepeatQueue): Promise<number> {
  let removed = 0;
  for (const { queue: name, key } of LEGACY_MAINTENANCE_REPEATS) {
    const queue = open(name);
    try {
      if (await queue.removeJobScheduler(key)) removed += 1;
    } finally {
      await queue.close().catch(() => undefined);
    }
  }
  return removed;
}
