import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource, type QueryRunner } from "typeorm";
import { APP_ENTITIES } from "../database/entities";
import { InitFleet1730000000000 } from "../migrations/1730000000000-InitFleet";
import { AddCliInstalls1797402400000 } from "../migrations/1797402400000-AddCliInstalls";

const TABLES = ["ai_cli_install_states", "ai_cli_install_targets", "ai_cli_installs"];
const migration = new AddCliInstalls1797402400000();

function recorded(run: (runner: QueryRunner) => Promise<void>): Promise<string[]> {
  const queries: string[] = [];
  return run({ query: async (sql: string) => { queries.push(sql.trim()); return []; } } as unknown as QueryRunner).then(() => queries);
}

describe("the AI CLI installs migration", () => {
  it("[TC-PDHOST-120] only adds tables of its own, and drops exactly those again", async () => {
    const up = await recorded((runner) => migration.up(runner));
    for (const sql of up) expect(sql).toMatch(/^CREATE (TABLE "ai_cli_install|(UNIQUE )?INDEX "[^"]+" ON "ai_cli_install)/);
    expect(up.flatMap((sql) => /^CREATE TABLE "([^"]+)"/.exec(sql)?.[1] ?? []).sort()).toEqual(TABLES);
    expect((await recorded((runner) => migration.down(runner))).sort()).toEqual(TABLES.map((table) => `DROP TABLE "${table}"`));
  });
});

/** Runs when `PDMUX_TEST_POSTGRES_URL` names a server; it makes a database of its own and drops it after. */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const NAME = `pdmux_ai_clis_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

describe("the AI CLI installs tables on PostgreSQL", () => {
  let admin: DataSource | null = null;
  let db: DataSource;
  const run = async (step: (runner: QueryRunner) => Promise<void>): Promise<void> => {
    const runner = db.createQueryRunner();
    try { await step(runner); } finally { await runner.release(); }
  };
  const tables = async (): Promise<string[]> => ((await db.query(`SELECT "tablename" FROM "pg_tables" WHERE "tablename" LIKE 'ai_cli_install%'`)) as { tablename: string }[]).map(({ tablename }) => tablename).sort();

  beforeAll(async () => {
    if (!SERVER) return;
    admin = new DataSource({ type: "postgres", url: SERVER });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${NAME}"`);
    const url = new URL(SERVER);
    url.pathname = `/${NAME}`;
    db = new DataSource({ type: "postgres", url: url.toString(), entities: APP_ENTITIES });
    await db.initialize();
    await db.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"`);
    await run((runner) => new InitFleet1730000000000().up(runner));
  }, 30_000);
  afterAll(async () => {
    if (!admin) return;
    await db?.destroy();
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}"`);
    await admin.destroy();
  });

  it.skipIf(!SERVER)("[TC-PDHOST-120] they are the entities' tables, go away and come back", async () => {
    await run((runner) => migration.up(runner));
    expect(await tables()).toEqual(TABLES);
    const { upQueries } = await db.driver.createSchemaBuilder().log();
    expect(upQueries.map(({ query }) => query).filter((query) => query.includes("ai_cli_install"))).toEqual([]);
    await run((runner) => migration.down(runner));
    expect(await tables()).toEqual([]);
    await run((runner) => migration.up(runner));
    expect(await tables()).toEqual(TABLES);
  });

  it.skipIf(!SERVER)("[TC-PDHOST-120] one version of a program in a scope; a target is a tag or a host; a state outlives the install and goes with the host", async () => {
    const [host, install, other] = [randomUUID(), randomUUID(), randomUUID()];
    await db.query(`INSERT INTO "hosts" ("id", "organizationId", "label") VALUES ($1, 'org-a', 'h')`, [host]);
    const add = (id: string, organizationId: string): Promise<unknown> =>
      db.query(`INSERT INTO "ai_cli_installs" ("id", "organizationId", "programId", "version", "files", "checkedBy", "revision") VALUES ($1, $2, 'claude', '2.1.357', '[]', 'signature', $1)`, [id, organizationId]);
    await add(install, "org-a");
    await add(other, "org-b");
    await expect(add(randomUUID(), "org-a")).rejects.toThrow("IDX_ai_cli_installs_organization_program");
    const target = (id: string, tag: string | null, hostId: string | null): Promise<unknown> =>
      db.query(`INSERT INTO "ai_cli_install_targets" ("id", "installId", "tag", "hostId") VALUES ($1, $2, $3, $4)`, [randomUUID(), id, tag, hostId]);
    await expect(target(install, null, null)).rejects.toThrow("CHK_ai_cli_install_targets_one");
    await expect(target(install, "x", host)).rejects.toThrow("CHK_ai_cli_install_targets_one");
    for (const id of [install, other]) { await target(id, "x", null); await target(id, null, host); }
    await expect(target(install, "x", null)).rejects.toThrow("IDX_ai_cli_install_targets_tag");
    await db.query(`INSERT INTO "ai_cli_install_states" ("hostId", "programId", "state") VALUES ($1, 'claude', 'installed')`, [host]);
    const count = async (table: string): Promise<number> => Number(((await db.query(`SELECT count(*) AS n FROM "${table}"`)) as { n: string }[])[0]?.n);
    await db.query(`DELETE FROM "ai_cli_installs" WHERE "id" = $1`, [install]);
    expect([await count("ai_cli_install_targets"), await count("ai_cli_install_states")]).toEqual([2, 1]);
    await db.query(`DELETE FROM "hosts" WHERE "id" = $1`, [host]);
    expect([await count("ai_cli_install_targets"), await count("ai_cli_install_states")]).toEqual([1, 0]);
  });
});
