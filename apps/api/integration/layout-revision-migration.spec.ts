import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource, type DataSourceOptions } from "typeorm";
import { createDataSourceOptions } from "../src/database/app-data-source";

/**
 * The layout write counter (`AddUserLayoutRevision1792980000000`) goes up, down and up again on a
 * filled database: every layout row stays as it was, emoji and all, and the column comes back at 0.
 * Run by `bun run test:migrations` against its own PostgreSQL; it makes a database of its own.
 */
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this destructive fixture only through bun run test:migrations");
}

async function run(args: string[], db: string): Promise<{ code: number; tail: string }> {
  const child = Bun.spawn([process.execPath, ...args], { cwd: join(__dirname, ".."), env: { ...process.env, POSTGRES_DB: db }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, tail: (out + err).slice(-1500) };
}

describe("[TC-PDWEB-403] the layout revision migration on a filled database", () => {
  it("[TC-PDWEB-403] up, down, up keeps every layout row", async () => {
    const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
    const name = `layoutrev_${randomUUID().replaceAll("-", "")}`;
    const admin = new DataSource({ ...base, entities: [], migrations: [] } as DataSourceOptions);
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${name}"`);
    await admin.destroy();
    const up1 = await run(["scripts/run-migrations.mjs"], name);
    expect(up1.code, up1.tail).toBe(0);
    const db = new DataSource({ ...base, database: name, entities: [], migrations: [] } as DataSourceOptions);
    await db.initialize();
    const last = async (): Promise<string | undefined> => ((await db.query(`SELECT name FROM migrations ORDER BY id DESC LIMIT 1`)) as Array<{ name: string }>)[0]?.name;
    // The migrations made since go down first, newest first: a revert takes the last one applied.
    for (let newer = 0; newer < 50 && (await last()) !== "AddUserLayoutRevision1792980000000"; newer++) {
      const undone = await run(["src/database/migrate.ts", "--revert"], name);
      expect(undone.code, undone.tail).toBe(0);
    }
    expect(await last()).toBe("AddUserLayoutRevision1792980000000");
    for (let i = 0; i < 40; i++) {
      await db.query(`INSERT INTO user_layouts ("userId", name, "isDefault", payload, revision) VALUES ($1, $2, $3, $4, $5)`, [
        `u${i % 5}`, `layout-${String(i).padStart(2, "0")}`, i < 5,
        JSON.stringify({ mode: "split4", slots: [{ id: "p1", hostId: "h", kind: "attach", session: `s-${i}-\u{1F600}` }, null], __label: `L ${i} \u{1F600}` }), i * 3,
      ]);
    }
    const snapshot = async (): Promise<unknown[]> =>
      ((await db.query(`SELECT * FROM user_layouts ORDER BY name`)) as Array<Record<string, unknown>>).map(({ revision: _r, ...rest }) => rest);
    const hasColumn = async (): Promise<number> =>
      ((await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'user_layouts' AND column_name = 'revision'`)) as unknown[]).length;
    const before = await snapshot();
    expect(before).toHaveLength(40);
    const down = await run(["src/database/migrate.ts", "--revert"], name);
    expect(down.code, down.tail).toBe(0);
    expect(await hasColumn()).toBe(0);
    expect(await snapshot()).toEqual(before);
    const up2 = await run(["scripts/run-migrations.mjs"], name);
    expect(up2.code, up2.tail).toBe(0);
    expect(await hasColumn()).toBe(1);
    expect(await snapshot()).toEqual(before);
    expect(await db.query<{ revision: number }[]>(`SELECT DISTINCT revision FROM user_layouts`)).toEqual([{ revision: 0 }]);
    await db.destroy();
  }, 180_000);
});
