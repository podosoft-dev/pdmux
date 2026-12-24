import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource, type QueryRunner } from "typeorm";
import { APP_ENTITIES } from "../database/entities";
import { AddApiKeyPermissions1797402800000 } from "../migrations/1797402800000-AddApiKeyPermissions";
import { ApiKeyPermission } from "./key-permission.entity";
import { KeyPermissionsService } from "./key-permissions.service";

/** Runs when `PDMUX_TEST_POSTGRES_URL` names a server, as `bun run test:migrations` does in CI; it makes a database of its own and drops it after. */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED && !SERVER) throw new Error("bun run test:migrations has to name its server: these cases would be skipped");
const NAME = `pdmux_key_permissions_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const migration = new AddApiKeyPermissions1797402800000();

describe("the migration of API keys' extra permissions", () => {
  it("[TC-PDMCP-195] it only makes a table of its own, and drops exactly that again", async () => {
    const queries: string[] = [];
    const runner = { query: async (sql: string) => { queries.push(sql.trim()); return []; } } as unknown as QueryRunner;
    await migration.up(runner);
    for (const sql of queries) expect(sql).toMatch(/^CREATE (TABLE "api_key_permissions" |(UNIQUE )?INDEX "[^"]+" ON "api_key_permissions" )/);
    queries.length = 0;
    await migration.down(runner);
    expect(queries).toEqual(['DROP TABLE "api_key_permissions"']);
  });
});

describe("API keys' extra permissions on PostgreSQL", () => {
  let admin: DataSource | null = null;
  let db: DataSource;
  const run = async (step: (runner: QueryRunner) => Promise<void>): Promise<void> => {
    const runner = db.createQueryRunner();
    try { await step(runner); } finally { await runner.release(); }
  };
  const keys = async (): Promise<unknown> => db.query(`SELECT * FROM "apikey" ORDER BY "id"`);
  const there = async (): Promise<boolean> => ((await db.query(`SELECT to_regclass('api_key_permissions') AS t`)) as { t: string | null }[])[0]?.t !== null;

  beforeAll(async () => {
    if (!SERVER) return;
    admin = new DataSource({ type: "postgres", url: SERVER });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${NAME}"`);
    const url = new URL(SERVER);
    url.pathname = `/${NAME}`;
    db = new DataSource({ type: "postgres", url: url.toString(), entities: APP_ENTITIES });
    await db.initialize();
    // The sign-in library's table, as far as a key's row says what the key may do.
    await db.query(`CREATE TABLE "apikey" ("id" text PRIMARY KEY, "referenceId" text NOT NULL, "permissions" text, "expiresAt" timestamptz)`);
    await db.query(`INSERT INTO "apikey" VALUES ('key-1', 'boss', '{"access":["admin"],"scopes":["workflow:approve"]}', now()), ('key-2', 'boss', NULL, NULL)`);
  }, 30_000);
  afterAll(async () => {
    if (!admin) return;
    await db?.destroy();
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}"`);
    await admin.destroy();
  });

  it.skipIf(!SERVER)("[TC-PDMCP-195] it is the entity's table, goes away and comes back, and no key changes", async () => {
    const before = await keys();
    await run((runner) => migration.up(runner));
    // What TypeORM would still change to make the table match the entity: only who makes the id, as in the older tables.
    const { upQueries } = await db.driver.createSchemaBuilder().log();
    const left = upQueries.map(({ query }) => query).filter((query) => query.includes("api_key_permissions"));
    expect(left.filter((query) => !/ALTER COLUMN "id" SET DEFAULT/.test(query))).toEqual([]);
    const service = new KeyPermissionsService(db, async () => true);
    const key = { keyId: "key-1", name: "k", userId: "boss", tier: "admin" } as const;
    expect(await service.held(key)).toEqual([]);
    await service.give("boss", "key-1", ["teams:share"], 1);
    expect(await keys()).toEqual(before);
    await run((runner) => migration.down(runner));
    expect([await there(), await keys()]).toEqual([false, before]);
    await run((runner) => migration.up(runner));
    expect([await there(), await service.held(key), await keys()]).toEqual([true, [], before]);
  });

  it.skipIf(!SERVER)("[TC-PDMCP-190] five givings at the same moment leave one record alive", async () => {
    const service = new KeyPermissionsService(db, async () => true);
    const done = await Promise.allSettled(Array.from({ length: 5 }, () => service.give("boss", "key-1", ["runs:override", "teams:share"], 7)));
    expect(done.map(({ status }) => status)).toEqual(Array.from({ length: 5 }, () => "fulfilled"));
    const rows = await db.getRepository(ApiKeyPermission).findBy({ keyId: "key-1" });
    expect(rows.filter(({ endedAt }) => endedAt === null).map(({ permission }) => permission).sort()).toEqual(["runs:override", "teams:share"]);
    expect(rows).toHaveLength(10);
    await expect(db.query(`INSERT INTO "api_key_permissions" ("keyId", "permission", "grantedBy", "grantedAt", "expiresAt") VALUES ('key-1', 'teams:share', 'boss', now(), now())`))
      .rejects.toThrow("IDX_api_key_permissions_open");
  });
});
