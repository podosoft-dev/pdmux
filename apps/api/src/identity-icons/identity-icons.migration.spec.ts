import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource, type QueryRunner } from "typeorm";
import { AddIdentityIcons1797403100000 } from "../migrations/1797403100000-AddIdentityIcons";
import { IdentityIcon } from "./identity-icon.entity";
import { IdentityIconsService } from "./identity-icons.service";

const migration = new AddIdentityIcons1797403100000();
const PICTURE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";

function recorded(run: (runner: QueryRunner) => Promise<void>): Promise<string[]> {
  const queries: string[] = [];
  return run({ query: async (sql: string) => { queries.push(sql.trim()); return []; } } as unknown as QueryRunner).then(() => queries);
}

describe("the identity icons migration", () => {
  it("[TC-PDHOST-145] makes one table with one row for a key and theme, and drops exactly that", async () => {
    const [up] = await recorded((runner) => migration.up(runner));
    expect(up).toMatch(/^CREATE TABLE "identity_icons"/);
    expect(up).toContain('PRIMARY KEY ("key", "theme")');
    expect(await recorded((runner) => migration.down(runner))).toEqual(['DROP TABLE "identity_icons"']);
  });
});

/** Runs when `PDMUX_TEST_POSTGRES_URL` names a server; it makes a database of its own and drops it after. */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const NAME = `pdmux_icons_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

describe("the identity icons table on PostgreSQL", () => {
  let admin: DataSource | null = null;
  let db: DataSource;
  const run = async (step: (runner: QueryRunner) => Promise<void>): Promise<void> => {
    const runner = db.createQueryRunner();
    try { await step(runner); } finally { await runner.release(); }
  };

  beforeAll(async () => {
    if (!SERVER) return;
    admin = new DataSource({ type: "postgres", url: SERVER });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${NAME}"`);
    const url = new URL(SERVER);
    url.pathname = `/${NAME}`;
    db = new DataSource({ type: "postgres", url: url.toString(), entities: [IdentityIcon] });
    await db.initialize();
  }, 30_000);
  afterAll(async () => {
    if (!admin) return;
    await db?.destroy();
    await admin.query(`DROP DATABASE "${NAME}" WITH (FORCE)`);
    await admin.destroy();
  });

  it.skipIf(!SERVER)("[TC-PDHOST-145] goes up, keeps one row through parallel writes, goes down and up again", async () => {
    await run((runner) => migration.up(runner));
    // The entity and the table say the same.
    expect((await db.driver.createSchemaBuilder().log()).upQueries.map((query) => query.query)).toEqual([]);
    const icons = new IdentityIconsService(db.getRepository(IdentityIcon));
    await Promise.all(Array.from({ length: 8 }, () => icons.put("vim", "light", PICTURE)));
    await icons.put("vim", "dark", PICTURE);
    const list = await icons.list();
    expect(list.map((row) => row.theme)).toEqual(["dark", "light"]);
    expect((await icons.picture("vim", "light", list[1]!.imageId)).subarray(1, 4).toString()).toBe("PNG");
    expect(await icons.remove("vim", "light")).toBe(true);
    expect(await icons.remove("vim", "light")).toBe(false);
    await run((runner) => migration.down(runner));
    expect((await db.query(`SELECT to_regclass('identity_icons') AS t`)) as unknown).toEqual([{ t: null }]);
    await run((runner) => migration.up(runner));
    expect(await icons.list()).toEqual([]);
  });
});
