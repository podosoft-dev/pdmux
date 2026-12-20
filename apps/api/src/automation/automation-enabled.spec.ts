import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";

import { configureAuthQueryDatabase } from "../auth/db";
import { initializeDesktopSchema } from "../database/desktop-schema";
import { automationEnabledSince } from "./automation-enabled";

/** Over the desktop's SQLite; PostgreSQL: `integration/automation-default-postgres.spec.ts`. */
describe("[TC-PDCOORD-213] since when the server takes automated input", () => {
  let sql: SQL;
  let previous: SQL | undefined;
  beforeEach(async () => {
    sql = new SQL("sqlite://:memory:");
    await initializeDesktopSchema(sql);
    previous = configureAuthQueryDatabase(sql);
  });
  afterEach(async () => {
    configureAuthQueryDatabase(previous);
    await sql.close();
  });

  it("[TC-PDCOORD-213] is the moment it was switched on, in UTC, and nothing while it is off", async () => {
    expect(await automationEnabledSince()).toBeNull();
    await sql`UPDATE "app_setting" SET "value" = 'true', "updatedAt" = CURRENT_TIMESTAMP WHERE "key" = 'automationEnabled'`;
    const since = await automationEnabledSince();
    expect(Math.abs((since ?? 0) - Date.now())).toBeLessThan(5_000);
    await sql`UPDATE "app_setting" SET "updatedAt" = '2026-12-19T08:00:00.000Z' WHERE "key" = 'automationEnabled'`;
    expect(await automationEnabledSince()).toBe(Date.parse("2026-12-19T08:00:00.000Z"));
  });

  it("[TC-PDCOORD-213] is nothing where it cannot be read", async () => {
    await sql`DROP TABLE "app_setting"`;
    expect(await automationEnabledSince()).toBeNull();
  });
});
