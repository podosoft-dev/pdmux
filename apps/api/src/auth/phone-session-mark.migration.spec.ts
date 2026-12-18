import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import type { QueryRunner } from "typeorm";
import { MarkPhoneSessions1797400500000 } from "../migrations/1797400500000-MarkPhoneSessions";

/** Phone sessions made before the server named the app on them are marked by their user agent. */

const PHONE = "PDMux/1 CFNetwork/1568.300.101 Darwin/24.3.0";
const AGENTS: Record<string, string | null> = {
  phone: PHONE,
  "phone-new-build": "PDMux/7 CFNetwork/3826.400.120 Darwin/25.1.0",
  safari: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1",
  desktop: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) pdmux/0.24.0 Chrome/138.0.0.0 Electron/37.2.0 Safari/537.36",
  "phone-text-later": `Mozilla/5.0 ${PHONE}`,
  "other-app": "PDMuxCLI/1 CFNetwork/1568.300.101 Darwin/24.3.0",
  empty: "",
  none: null,
};

function sqlite(withColumn = true): { db: Database; runner: QueryRunner } {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE "session" ("id" text PRIMARY KEY, "userAgent" text${withColumn ? ', "clientApp" text' : ""})`);
  const insert = db.prepare('INSERT INTO "session" ("id", "userAgent") VALUES (?1, ?2)');
  for (const [id, agent] of Object.entries(AGENTS)) insert.run(id, agent);
  // The same runner `database/sqlite-migrator.ts` hands a migration.
  const runner = { connection: { options: { type: "better-sqlite3" } }, query: (sql: string): Promise<unknown> => Promise.resolve(db.run(sql)) } as unknown as QueryRunner;
  return { db, runner };
}

const marked = (db: Database): string[] =>
  db.query<{ id: string }, []>(`SELECT "id" FROM "session" WHERE "clientApp" = 'pdmux-ios' ORDER BY "id"`).all().map((row) => row.id);

describe("MarkPhoneSessions", () => {
  it("[TC-PDTEAM-073] marks the sessions the phone app's sign-in made, and no browser's, desktop's or other client's", async () => {
    const { db, runner } = sqlite();
    db.run(`UPDATE "session" SET "clientApp" = 'some-other-app' WHERE "id" = 'other-app'`);
    await new MarkPhoneSessions1797400500000().up(runner);
    expect(marked(db)).toEqual(["phone", "phone-new-build"]);
    // A mark already there is kept, and running it again changes nothing.
    expect(db.query<{ clientApp: string }, []>(`SELECT "clientApp" FROM "session" WHERE "id" = 'other-app'`).get()?.clientApp).toBe("some-other-app");
    await new MarkPhoneSessions1797400500000().up(runner);
    expect(marked(db)).toEqual(["phone", "phone-new-build"]);
    await new MarkPhoneSessions1797400500000().down();
    expect(marked(db)).toEqual(["phone", "phone-new-build"]);
  });

  it("names the command to run when Better Auth has not added the column, on SQLite and on Postgres", async () => {
    await expect(new MarkPhoneSessions1797400500000().up(sqlite(false).runner)).rejects.toThrow("migrate:all");
    const queries: string[] = [];
    const postgres = (exist: boolean): QueryRunner => ({
      connection: { options: { type: "postgres" } },
      query: (sql: string): Promise<unknown[]> => { queries.push(sql); return Promise.resolve(sql.startsWith("SELECT") ? [{ exist }] : []); },
    }) as unknown as QueryRunner;
    await expect(new MarkPhoneSessions1797400500000().up(postgres(false))).rejects.toThrow("migrate:all");
    expect(queries.filter((sql) => sql.startsWith("UPDATE"))).toEqual([]);
    await new MarkPhoneSessions1797400500000().up(postgres(true));
    expect(queries.filter((sql) => sql.startsWith("UPDATE"))).toEqual([
      `UPDATE "session" SET "clientApp" = 'pdmux-ios' WHERE "clientApp" IS NULL AND "userAgent" LIKE 'PDMux/% CFNetwork/%'`,
    ]);
  });
});
