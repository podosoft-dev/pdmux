import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource, type QueryRunner } from "typeorm";
import { APP_ENTITIES } from "../database/entities";
import { HttpConnection } from "../http-connections/http-connection.entity";
import { AddSecretRequests1797403000000 } from "../migrations/1797403000000-AddSecretRequests";
import { AWAY, bench, togetherCases, type Bench } from "./secret-requests.fixture";

/** Runs when `PDMUX_TEST_POSTGRES_URL` names a server, as `bun run test:migrations` does in CI; it makes a database of its own and drops it after. */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED && !SERVER) throw new Error("bun run test:migrations has to name its server: these cases would be skipped");
const migration = new AddSecretRequests1797403000000();
setDefaultTimeout(60_000);

describe("the migration of secret requests", () => {
  it("[TC-PDMCP-549] it only makes a table of its own, and drops exactly that again", async () => {
    const queries: string[] = [];
    const runner = { query: async (sql: string) => { queries.push(sql.trim()); return []; } } as unknown as QueryRunner;
    await migration.up(runner);
    for (const sql of queries) expect(sql).toMatch(/^CREATE (TABLE "secret_requests" |(UNIQUE )?INDEX "[^"]+" ON "secret_requests" )/);
    queries.length = 0;
    await migration.down(runner);
    expect(queries).toEqual(['DROP TABLE "secret_requests"']);
  });
});

describe.skipIf(!SERVER)("secret requests on PostgreSQL", () => {
  const name = `pdmux_secret_requests_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: DataSource;
  let db: DataSource;
  const run = async (step: (runner: QueryRunner) => Promise<void>): Promise<void> => {
    const runner = db.createQueryRunner();
    try { await step(runner); } finally { await runner.release(); }
  };
  beforeAll(async () => {
    admin = await new DataSource({ type: "postgres", url: SERVER }).initialize();
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = Object.assign(new URL(SERVER), { pathname: `/${name}` }).href;
    // The connections' table as the entity has it; the requests' own comes from its migration.
    const first = await new DataSource({ type: "postgres", url, entities: [HttpConnection], synchronize: true }).initialize();
    await first.destroy();
    db = await new DataSource({ type: "postgres", url, entities: APP_ENTITIES, extra: { max: 24 } }).initialize();
    await run((runner) => migration.up(runner));
  });
  afterAll(async () => {
    await db?.destroy();
    await admin?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.destroy();
  });

  it("[TC-PDMCP-549] the migration makes the entity's table, and it goes away and comes back", async () => {
    // What TypeORM would still change to make the table match the entity: only who makes the id, as in the older tables.
    const { upQueries } = await db.driver.createSchemaBuilder().log();
    const left = upQueries.map(({ query }) => query).filter((query) => query.includes("secret_requests"));
    expect(left.filter((query) => !/ALTER COLUMN "id" SET DEFAULT/.test(query))).toEqual([]);
    const there = async (): Promise<unknown> => ((await db.query(`SELECT to_regclass('secret_requests') IS NOT NULL AS t`)) as { t: boolean }[])[0]?.t;
    await run((runner) => migration.down(runner));
    expect(await there()).toBe(false);
    await run((runner) => migration.up(runner));
    expect(await there()).toBe(true);
  });

  togetherCases(() => bench(db));

  it("[TC-PDMCP-541] a value waits for an address that is being written, and is refused by it", async () => {
    const at: Bench = bench(db);
    const connection = await at.connection("tracker");
    const id = await at.ask("tracker");
    let stored: Promise<string> | undefined;
    let done = false;
    await db.transaction(async (manager) => {
      await manager.getRepository(HttpConnection).update({ id: connection }, { baseUrl: AWAY });
      stored = at.store(id, "for-home").finally(() => { done = true; });
      await Bun.sleep(300);
      expect(done).toBe(false);
    });
    expect(await stored).toBe("SECRET_REQUEST_CLOSED address-changed");
    expect(await at.sent(connection)).toEqual({ to: AWAY, headers: {} });
  });
});
