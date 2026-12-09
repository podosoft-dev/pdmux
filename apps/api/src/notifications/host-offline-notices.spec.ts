import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { Host } from "../hosts/host.entity";
import { HostOfflineNotices } from "./host-offline-notices";
import type { PdmuxNotice } from "./pdmux-notices";

describe("[TC-PDNOTIFY-003] a host that goes quiet is announced once", () => {
  it("reports a host once when its silence crosses the limit, never a connected or disabled one, and again after it returns and leaves", async () => {
    const root = await mkdtemp(join(tmpdir(), "pdmux-offline-test-"));
    const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "t.sqlite"), entities: APP_ENTITIES, synchronize: true });
    await db.initialize();
    try {
      const hosts = db.getRepository(Host);
      const clock = { now: Date.parse("2026-12-09T12:00:00Z") };
      const at = (ms: number): Date => new Date(clock.now + ms);
      const row = (label: string, lastSeenAt: Date, enabled = true): Partial<Host> => ({ organizationId: "personal:owner", label, lastSeenAt, enabled });
      const [quiet, connected, disabled] = await hosts.save([
        row("quiet", at(-30_000)), row("connected", at(-30_000)), row("parked", at(-30_000), false),
      ].map((value) => hosts.create(value)));
      const sent: PdmuxNotice[] = [];
      const notices = new HostOfflineNotices(hosts, { emit: async (notice) => { sent.push(notice); } }, {
        afterSec: 300,
        isConnected: (id) => id === connected?.id,
        now: () => clock.now,
      });

      expect(await notices.sweep()).toBe(0);
      for (let minute = 0; minute < 10; minute += 1) {
        clock.now += 60_000;
        await notices.sweep();
      }
      expect(sent.map((notice) => [notice.event, notice.title])).toEqual([["host.offline", "quiet is offline"]]);
      expect(sent[0]?.message).toContain("has not reported for 5 min");

      // Back, then away again: a new outage.
      await hosts.update({ id: quiet!.id }, { lastSeenAt: at(0) });
      for (let minute = 0; minute < 7; minute += 1) {
        clock.now += 60_000;
        await notices.sweep();
      }
      expect(sent.map((notice) => notice.title)).toEqual(["quiet is offline", "quiet is offline"]);
      expect(sent[0]?.dedupeKey).not.toBe(sent[1]?.dedupeKey);
      expect(disabled?.enabled).toBe(false);
    } finally {
      await db.destroy();
      await rm(root, { recursive: true, force: true });
    }
  });
});
