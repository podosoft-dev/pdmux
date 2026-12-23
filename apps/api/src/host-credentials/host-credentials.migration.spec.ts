import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource, type QueryRunner } from "typeorm";
import { APP_ENTITIES } from "../database/entities";
import { InitFleet1730000000000 } from "../migrations/1730000000000-InitFleet";
import { AddVmProviders1792400000000 } from "../migrations/1792400000000-AddVmProviders";
import { AddHostCredentials1797402200000 } from "../migrations/1797402200000-AddHostCredentials";
import { HostCredentialsService } from "./host-credentials.service";

const TABLES = ["host_credential_states", "host_credential_targets", "host_credentials"];

function recorded(run: (runner: QueryRunner) => Promise<void>): Promise<string[]> {
  const queries: string[] = [];
  return run({ query: async (sql: string) => { queries.push(sql.trim()); return []; } } as unknown as QueryRunner).then(() => queries);
}

describe("the host credentials migration", () => {
  it("[TC-PDHOST-091] only adds tables of its own and one empty column, and drops exactly those again", async () => {
    const up = await recorded((runner) => new AddHostCredentials1797402200000().up(runner));
    // Which of a VM provider's settings were confirmed is the one thing it adds to a table that is there.
    expect(up.pop()).toBe('ALTER TABLE "vm_providers" ADD "confirmedSettings" varchar(64)');
    for (const sql of up) expect(sql).toMatch(/^CREATE (TABLE "host_credential|(UNIQUE )?INDEX "[^"]+" ON "host_credential)/);
    expect(up.flatMap((sql) => /^CREATE TABLE "([^"]+)"/.exec(sql)?.[1] ?? []).sort()).toEqual(TABLES);
    const down = await recorded((runner) => new AddHostCredentials1797402200000().down(runner));
    expect(down.shift()).toBe('ALTER TABLE "vm_providers" DROP COLUMN "confirmedSettings"');
    expect([...down].sort()).toEqual(TABLES.map((table) => `DROP TABLE "${table}"`));
  });
});

/** Runs when `PDMUX_TEST_POSTGRES_URL` names a server, as `bun run test:migrations` does in CI; it makes a database of its own and drops it after. */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED && !SERVER) throw new Error("bun run test:migrations has to name its server: these cases would be skipped");
const NAME = `pdmux_credentials_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

describe("the host credentials tables on PostgreSQL", () => {
  let admin: DataSource | null = null;
  let db: DataSource;
  const run = async (step: (runner: QueryRunner) => Promise<void>): Promise<void> => {
    const runner = db.createQueryRunner();
    try { await step(runner); } finally { await runner.release(); }
  };
  const migration = new AddHostCredentials1797402200000();
  const tables = async (): Promise<string[]> => ((await db.query(`SELECT "tablename" FROM "pg_tables" WHERE "tablename" LIKE 'host_credential%' ORDER BY 1`)) as { tablename: string }[]).map(({ tablename }) => tablename);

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
    await run((runner) => new AddVmProviders1792400000000().up(runner));
  }, 30_000);
  afterAll(async () => {
    if (!admin) return;
    await db?.destroy();
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}"`);
    await admin.destroy();
  });

  it.skipIf(!SERVER)("[TC-PDHOST-091] they are the entities' tables, go away and come back", async () => {
    await run((runner) => migration.up(runner));
    expect(await tables()).toEqual(TABLES);
    // What TypeORM would still change to make the database match the entities.
    const { upQueries } = await db.driver.createSchemaBuilder().log();
    expect(upQueries.map(({ query }) => query).filter((query) => query.includes("host_credential") || query.includes("confirmedSettings"))).toEqual([]);
    await run((runner) => migration.down(runner));
    expect(await tables()).toEqual([]);
    await run((runner) => migration.up(runner));
    expect(await tables()).toEqual(TABLES);
  });

  it.skipIf(!SERVER)("[TC-PDHOST-091] a target is a tag or a host, and goes with its credential or host; a state outlives the credential", async () => {
    const [host, credential, other] = [randomUUID(), randomUUID(), randomUUID()];
    await db.query(`INSERT INTO "hosts" ("id", "organizationId", "label") VALUES ($1, 'org-a', 'h')`, [host]);
    for (const [id, name] of [[credential, "a"], [other, "b"]]) {
      await db.query(`INSERT INTO "host_credentials" ("id", "organizationId", "name", "kind", "target", "secret", "revision") VALUES ($1, 'org-a', $2, 'env', 'A', 's', $1)`, [id, name]);
    }
    const target = (id: string, tag: string | null, hostId: string | null): Promise<unknown> =>
      db.query(`INSERT INTO "host_credential_targets" ("id", "credentialId", "tag", "hostId") VALUES ($1, $2, $3, $4)`, [randomUUID(), id, tag, hostId]);
    await expect(target(credential, null, null)).rejects.toThrow("CHK_host_credential_targets_one");
    await expect(target(credential, "x", host)).rejects.toThrow("CHK_host_credential_targets_one");
    for (const id of [credential, other]) { await target(id, "x", null); await target(id, null, host); }
    await expect(target(credential, "x", null)).rejects.toThrow("IDX_host_credential_targets_tag");
    await db.query(`INSERT INTO "host_credential_states" ("hostId", "credentialId", "credentialName", "kind", "target", "state") VALUES ($1, $2, 'a', 'env', 'A', 'applied')`, [host, credential]);
    const count = async (table: string): Promise<number> => Number(((await db.query(`SELECT count(*) AS n FROM "${table}"`)) as { n: string }[])[0]?.n);
    await db.query(`DELETE FROM "host_credentials" WHERE "id" = $1`, [credential]);
    expect([await count("host_credential_targets"), await count("host_credential_states")]).toEqual([2, 1]);
    await db.query(`DELETE FROM "hosts" WHERE "id" = $1`, [host]);
    expect([await count("host_credential_targets"), await count("host_credential_states")]).toEqual([1, 0]);
  });

  it.skipIf(!SERVER)("[TC-PDHOST-091] the service stores, assigns and withdraws on it", async () => {
    process.env.BETTER_AUTH_SECRET ??= "host-credentials-test-secret-of-32-characters";
    const service = new HostCredentialsService(db, { desktopShared: async () => new Set<string>() });
    const host = randomUUID();
    await db.query(`INSERT INTO "hosts" ("id", "organizationId", "label", "tags") VALUES ($1, 'org-b', 'h', '{build}')`, [host]);
    const made = await service.create("org-b", { name: "gh", kind: "env", target: "GH_TOKEN", value: "é-🔑-0123456789", targets: [{ tag: "build" }, { hostId: host }] }, "u1");
    expect(made.hosts).toMatchObject([{ hostId: host, state: "waiting", applied: "none" }]);
    expect((await service.itemsFor("org-b", host)).items).toMatchObject([{ value: "é-🔑-0123456789", revision: made.revision }]);
    await db.query(`UPDATE "host_credential_states" SET "tries" = 1, "appliedRevision" = "wantedRevision", "state" = 'applied' WHERE "hostId" = $1`, [host]);
    expect((await service.update("org-b", made.id, { value: "another-value", targets: [{ tag: "build" }] })).hosts).toMatchObject([{ state: "waiting", applied: "old" }]);
    await service.remove("org-b", made.id);
    expect(await service.list("org-b")).toMatchObject({ credentials: [], withdrawing: [{ id: made.id, name: "gh", hosts: [{ hostId: host, state: "withdrawing" }] }] });
  });
});
