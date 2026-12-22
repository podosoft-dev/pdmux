import { describe, expect, it } from "bun:test";
import { defaultRepeatStrategy } from "bullmq";
import { nextScheduledTime } from "../jobs-local/local-job.queue";
import { STALE_HOSTS_CRON } from "../hosts/stale-hosts.queue";
import { METRICS_PRUNE_CRON } from "../metrics/metrics.queue";

describe("[TC-PDHOST-083] maintenance cron schedules", () => {
  it("resolves a patched parser from both the API and the queue driver", async () => {
    for (const base of [__dirname, Bun.resolveSync("bullmq", __dirname)]) {
      const path = Bun.resolveSync("cron-parser/package.json", base);
      const { version }: { version: string } = await Bun.file(path).json();
      expect(Bun.semver.satisfies(version, ">=5.10.1")).toBe(true);
    }
  });

  it("runs the same maintenance schedule in either provider across a clock change", () => {
    const after = Date.UTC(2026, 2, 8, 6, 59);
    for (const [cron, expected] of [
      [STALE_HOSTS_CRON, Date.UTC(2026, 2, 8, 8, 43)],
      [METRICS_PRUNE_CRON, Date.UTC(2026, 2, 8, 7, 17)],
    ] as const) {
      const timezone = "America/New_York";
      expect(nextScheduledTime({ cron, timezone }, after)).toBe(expected);
      expect(defaultRepeatStrategy(after, { pattern: cron, tz: timezone })).toBe(expected);
    }
  });

  it("rejects a minute outside the clock in both providers", () => {
    const cron = "61 * * * *";
    expect(() => nextScheduledTime({ cron }, 0)).toThrow();
    expect(() => defaultRepeatStrategy(0, { pattern: cron, tz: "UTC" })).toThrow();
  });
});
