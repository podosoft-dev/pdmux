import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { removeLegacyMaintenanceRepeats } from "./legacy-maintenance-repeats";

// BullMQ 5 derived its default repeat key from name, id, end date, time zone and pattern.
function oldKey(job: string, pattern: string): string {
  return createHash("md5").update(`${job}:${job}:::${pattern}`).digest("hex");
}

describe("[TC-PDHOST-035] legacy maintenance repeats", () => {
  it("removes only the old repeats, leaves the job schedulers running and closes each queue", async () => {
    const entries = new Map([
      ["stale-hosts", new Set(["remove-stale-hosts", oldKey("remove-stale-hosts", "43 4 * * *")])],
      ["metrics-retention", new Set(["prune-metric-samples", oldKey("prune-metric-samples", "17 * * * *")])],
    ]);
    const closed: string[] = [];
    const cleanup = (): Promise<number> => removeLegacyMaintenanceRepeats((queue) => ({
      removeJobScheduler: async (key) => entries.get(queue)?.delete(key) ?? false,
      close: async () => { closed.push(queue); },
    }));
    expect(await cleanup()).toBe(2);
    expect(await cleanup()).toBe(0);
    expect(entries.get("stale-hosts")).toEqual(new Set(["remove-stale-hosts"]));
    expect(entries.get("metrics-retention")).toEqual(new Set(["prune-metric-samples"]));
    expect(closed).toEqual(["stale-hosts", "metrics-retention", "stale-hosts", "metrics-retention"]);
  });
});
