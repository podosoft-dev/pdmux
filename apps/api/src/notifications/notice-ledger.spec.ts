import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import type { QueryRunner } from "typeorm";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import type { TargetChannel } from "../notify/notify-channels";
import { NotifyService } from "../notify/notify-service";
import { deliveryLedger } from "./notice-ledger";
import { PdmuxNotices } from "./pdmux-notices";
import { SessionNotices } from "./session-notices";

// PodoKit's managed migration and notifier, as the notifier's own spec runs them: if the
// delivery log's table or `dedupeKey` column changes, the ledger fails here.

let sql: SQL;
let now: number;

const silent: TargetChannel = { fields: [{ key: "url", kind: "text", required: true, maxLength: 200 }], send: async () => {} };

beforeEach(async () => {
  sql = new SQL(":memory:", { adapter: "sqlite" });
  const runner = { connection: { options: { type: "better-sqlite3" } }, query: (text: string) => sql.unsafe(text) } as unknown as QueryRunner;
  await new InitNotifyTargets1792200000000().up(runner);
  now = Date.parse("2026-12-09T12:00:00.000Z");
});

afterEach(async () => {
  await sql.close();
});

describe("[TC-PDNOTIFY-002] usage notices read the notifier's delivery log across restarts", () => {
  it("finds what the notifier recorded, so a restarted process does not deliver the window again", async () => {
    const notifier = new NotifyService({
      sql,
      provider: "sqlite",
      jobs: () => null,
      env: { NOTIFY_LINK_ORIGIN: "https://app.example.com" },
      logger: { warn: () => {} },
      audit: () => {},
      now: () => now,
      channels: { webhook: silent },
    });
    const target = await notifier.createTarget({ name: "Ops", channel: "webhook", settings: { url: "https://203.0.113.10/hook" } }, null);
    // No throttle: the rule alone would deliver every notice it is handed.
    await notifier.createRule({ event: "usage.threshold", targetId: target.id }, null);
    const notices = new PdmuxNotices((request) => notifier.notify(request), () => "https://app.example.com");
    const ledger = deliveryLedger(() => sql);
    const start = (): SessionNotices => new SessionNotices(notices, { usagePct: 80, ledger, now: () => now });
    const resetsAt = Math.floor(now / 1000) + 3600;
    const usage = (usedPct: number) => [{ provider: "claude", account: "work", processes: 1, ts: null, windows: [{ key: "session", usedPct, remainingPct: null, resetsAt }] }];

    await start().noteHeartbeat({ id: "h1", label: "build-1" }, [], usage(85));
    await start().noteHeartbeat({ id: "h1", label: "build-1" }, [], usage(90));

    const key = `usage.threshold:h1:claude:work:session:${resetsAt * 1000}`;
    const rows = await sql<{ dedupeKey: string }[]>`SELECT "dedupeKey" FROM "notify_deliveries"`;
    expect(rows.map((row) => row.dedupeKey)).toEqual([key]);
    expect(await ledger.recorded(key)).toBe(true);
    expect(await ledger.recorded(`${key}0`)).toBe(false);
  });

  it("asks for the key as it was stored, cut to the column's length", async () => {
    const ledger = deliveryLedger(() => sql);
    const long = `usage.threshold:${"x".repeat(240)}`;
    await sql`INSERT INTO "notify_deliveries" ("id", "event", "severity", "targetName", "channel", "status", "title", "dedupeKey")
      VALUES (${"d1"}, ${"usage.threshold"}, ${"warning"}, ${"Ops"}, ${"webhook"}, ${"sent"}, ${"t"}, ${long.slice(0, 200)})`;
    expect(await ledger.recorded(long)).toBe(true);
  });
});
