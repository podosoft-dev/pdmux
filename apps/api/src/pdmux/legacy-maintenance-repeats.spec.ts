import { describe, expect, it } from "bun:test";
import { removeLegacyMaintenanceRepeats } from "./legacy-maintenance-repeats";

describe("[TC-PDHOST-035] legacy maintenance repeats", () => {
  it("removes the repeats the old provider added, by their exact pattern and job id, and closes each queue", async () => {
    const calls: unknown[] = [];
    const closed: string[] = [];
    const removed = await removeLegacyMaintenanceRepeats((queue) => ({
      removeRepeatable: async (name, repeat, jobId) => {
        calls.push([queue, name, repeat, jobId]);
        return queue === "stale-hosts";
      },
      close: async () => { closed.push(queue); },
    }));
    expect(calls).toEqual([
      ["stale-hosts", "remove-stale-hosts", { pattern: "43 4 * * *" }, "remove-stale-hosts"],
      ["metrics-retention", "prune-metric-samples", { pattern: "17 * * * *" }, "prune-metric-samples"],
    ]);
    expect(removed).toBe(1);
    expect(closed).toEqual(["stale-hosts", "metrics-retention"]);
  });
});
