import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource, Repository } from "typeorm";

import { createAppDataSource, createDataSourceOptions } from "../database/app-data-source";
import type { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { UserLayout } from "../prefs/user-layout.entity";
import { AutomationSlot } from "./automation-slot.entity";
import { AutomationSlots } from "./automation-slots";

/**
 * What happens at one moment on the desktop app's database, opened as the desktop opens it: one file and one
 * connection, which every request and job of the process shares. On PostgreSQL each transaction has a connection
 * of its own; here they take turns (`sqlite-driver.ts`).
 */

const HOST = "11111111-1111-4111-8111-111111111111";

let root: string;
let db: DataSource;
let rows: Repository<AutomationSlot>;
let layouts: Repository<UserLayout>;
let slots: AutomationSlots;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "pdmux-slots-"));
  db = createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(root, "pdmux.sqlite")}` }));
  await db.initialize();
  rows = db.getRepository(AutomationSlot);
  layouts = db.getRepository(UserLayout);
  slots = new AutomationSlots(db, rows);
});
afterAll(async () => {
  await db.destroy();
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await rows.clear();
  await layouts.clear();
});

const claimOf = (resource: string, holderId: string = randomUUID()): Parameters<AutomationSlots["claim"]>[0][number] => ({ resource, organizationId: "personal:owner", hostId: HOST, kind: "flow", holderId, expiresAt: new Date(Date.now() + 60_000) });
const layout = (name: string): { userId: string; name: string; isDefault: boolean; payload: Record<string, never> } => ({ userId: "owner", name, isDefault: false, payload: {} });
const many = <T>(count: number, make: (index: number) => Promise<T>): Promise<T[]> => Promise.all(Array.from({ length: count }, (_, index) => make(index)));

describe("claims at one moment on the desktop's database", () => {
  it("[TC-PDAUTO-458] every claim of a free place gets it", async () => {
    expect(await many(20, (index) => slots.claim([claimOf(`host:a:exec#${index}`)]))).toEqual(Array.from({ length: 20 }, () => true));
    expect(await rows.count()).toBe(20);
  });

  it("[TC-PDAUTO-458] as many get a place as there are, and no place has two holders", async () => {
    const places = ["host:a:exec#0", "host:a:exec#1", "host:a:exec#2"];
    const got = await many(12, () => { const { resource: _, ...claim } = claimOf(""); return slots.claimOne(places, claim); });
    expect(got.filter((place) => place !== null).sort()).toEqual(places);
    expect((await rows.find()).map((row) => row.resource).sort()).toEqual(places);
  });

  it("[TC-PDAUTO-458] a claim of two places takes both or neither", async () => {
    const got = await many(8, (index) => slots.claim(index % 2 === 0 ? [claimOf("left", `h${index}`), claimOf("right", `h${index}`)] : [claimOf("right", `h${index}`), claimOf("left", `h${index}`)]));
    expect(got.filter(Boolean)).toHaveLength(1);
    const held = await rows.find();
    expect([held.length, new Set(held.map((row) => row.holderId)).size]).toEqual([2, 1]);
  });
});

describe("what else writes at the moment a claim is refused", () => {
  it("[TC-PDAUTO-458] a write of other work is kept when the claim beside it is taken back", async () => {
    expect(await slots.claim([claimOf("taken")])).toBe(true);
    const names = Array.from({ length: 40 }, (_, index) => `n${index}`);
    const [refused] = await Promise.all([
      many(40, () => slots.claim([claimOf("taken")])),
      Promise.all(names.map((name) => layouts.insert(layout(name)))),
      Promise.all(names.map((name) => layouts.save(layouts.create(layout(`saved-${name}`))))),
    ]);
    expect(refused).toEqual(Array.from({ length: 40 }, () => false));
    expect((await layouts.find()).map((row) => row.name).sort()).toEqual([...names, ...names.map((name) => `saved-${name}`)].sort());
  });

  it("[TC-PDAUTO-458] nobody reads a transaction that is not done, and one that fails gives the connection back", async () => {
    let seen: Promise<number> = Promise.resolve(-1);
    const failed = db.transaction(async (manager) => {
      await manager.insert(UserLayout, layout("half"));
      seen = layouts.count();
      await Bun.sleep(5);
      await manager.transaction(async (inner) => { await inner.insert(UserLayout, layout("inner")); });
      expect(await manager.count(UserLayout)).toBe(2);
      throw new Error("The rest could not be written");
    });
    await expect(failed).rejects.toThrow("The rest could not be written");
    expect([await seen, await layouts.count()]).toEqual([0, 0]);
    expect(await slots.claim([claimOf("after")])).toBe(true);
  });

  it("[TC-PDAUTO-458] a part taken back leaves the rest of its transaction to itself, and the rest is kept", async () => {
    let beside: Promise<unknown> = Promise.resolve();
    await db.transaction(async (manager) => {
      await manager.insert(UserLayout, layout("before"));
      await expect(manager.transaction(async (inner) => { await inner.insert(UserLayout, layout("part")); throw new Error("part"); })).rejects.toThrow("part");
      beside = layouts.insert(layout("beside"));
      await Bun.sleep(5);
      expect((await manager.find(UserLayout)).map((row) => row.name)).toEqual(["before"]);
    });
    await beside;
    expect((await layouts.find()).map((row) => row.name).sort()).toEqual(["before", "beside"]);
  });

  it("[TC-PDAUTO-458] a transaction that cannot be committed is taken back whole before the next one begins", async () => {
    await db.query("CREATE TABLE IF NOT EXISTS parent (id integer PRIMARY KEY)");
    await db.query("CREATE TABLE IF NOT EXISTS child (parent integer REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)");
    const refused = db.transaction(async (manager) => {
      await manager.insert(UserLayout, layout("lost"));
      await manager.query("INSERT INTO child VALUES (7)");
    });
    const beside = layouts.insert(layout("beside"));
    await expect(refused).rejects.toThrow("FOREIGN KEY");
    await beside;
    expect((await layouts.find()).map((row) => row.name)).toEqual(["beside"]);
    expect(await slots.claim([claimOf("next")])).toBe(true);
  });
});

describe("a transaction nobody ends", () => {
  /** The next query of somebody else, or "waits" when it never gets its turn. */
  const next = (): Promise<string[] | "waits"> => Promise.race([layouts.find().then((found) => found.map((row) => row.name)), Bun.sleep(1_000).then(() => "waits" as const)]);

  it("[TC-PDAUTO-458] is taken back when its runner is released, and the next caller has its turn", async () => {
    const runner = db.createQueryRunner();
    await runner.startTransaction();
    await runner.manager.insert(UserLayout, layout("open"));
    await runner.release();
    expect(await next()).toEqual([]);
    await expect(runner.query("SELECT 1")).rejects.toThrow("released");
    await expect(runner.startTransaction()).rejects.toThrow("released");
    expect(await next()).toEqual([]);
    expect(await slots.claim([claimOf("after")])).toBe(true);
  });

  it("[TC-PDAUTO-458] of two begun together inside one the failure of either takes back all, what is still at work too", async () => {
    await db.query("CREATE TABLE IF NOT EXISTS part (number integer)");
    let working: Promise<unknown> = Promise.resolve();
    const failed = db.transaction(async (manager) => {
      await manager.insert(UserLayout, layout("around"));
      working = manager.transaction(async (inner) => {
        // Each a statement of its own, prepared anew: one is under way whenever the other part fails.
        for (let index = 0; index < 50; index += 1) await inner.query(`INSERT INTO part VALUES (${index})`);
      });
      await Promise.all([working, manager.transaction(() => Promise.reject(new Error("the other part")))]);
    });
    await expect(failed).rejects.toThrow("the other part");
    await expect(working).rejects.toThrow();
    expect(await next()).toEqual([]);
    expect(await db.query<unknown[]>("SELECT number FROM part")).toEqual([]);
    expect(await slots.claim([claimOf("after")])).toBe(true);
  });

  it("[TC-PDAUTO-458] SQLite ended itself, its disk full, gives the turn back before its runner is released", async () => {
    const [pages] = await db.query<Array<{ page_count: number }>>("PRAGMA page_count");
    await db.query(`PRAGMA max_page_count = ${(pages?.page_count ?? 0) + 2}`);
    const runner = db.createQueryRunner();
    try {
      await runner.startTransaction();
      const fill = async (): Promise<void> => { for (let index = 0; index < 50; index += 1) await runner.manager.insert(UserLayout, { ...layout(`big-${index}`), payload: { text: "x".repeat(8_000) } }); };
      await expect(fill()).rejects.toThrow("full");
      await expect(runner.rollbackTransaction()).rejects.toThrow("no transaction is active");
      expect(await next()).toEqual([]);
    } finally {
      await runner.release();
      await db.query("PRAGMA max_page_count = 1073741823");
    }
    expect(await slots.claim([claimOf("after")])).toBe(true);
  });
});

describe("the statements of the one connection", () => {
  it("[TC-PDAUTO-458] are prepared once for every caller, and anew after the database was closed", async () => {
    const own = createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(root, "again.sqlite")}` }));
    for (const _ of ["opened", "opened again"]) {
      await own.initialize();
      const prepared = spyOn((own.driver as unknown as { databaseConnection: BunSqliteDatabaseAdapter }).databaseConnection, "prepare");
      for (const _time of [1, 2, 3]) expect(await own.query<Array<{ answer: number }>>("SELECT 41 + 1 AS answer")).toEqual([{ answer: 42 }]);
      expect(prepared).toHaveBeenCalledTimes(1);
      await own.destroy();
    }
  });
});

it("[TC-PDAUTO-710] different simultaneous sessions share one workflow limit until release or expiry", async () => {
  const limit = { workflowId: randomUUID(), maxPerHost: 1, carrying: true };
  const now = Date.now();
  const pool = new AutomationSlots(db, rows, () => now);
  const lease = (hostId = HOST) => ({ ...claimOf(`lease:${hostId}/tmux/${randomUUID()}`), kind: "lease" as const, runId: randomUUID(), hostId });
  const attempts = await many(8, async () => {
    const claim = lease();
    try {
      return await pool.claim([claim], limit) ? claim.holderId : null;
    } catch (error: unknown) {
      expect(error).toMatchObject({ code: "SESSION_HOST_LIMIT" });
      return null;
    }
  });
  const winners = attempts.filter((id) => id !== null);
  expect(winners).toHaveLength(1);
  expect(await pool.claim([lease(randomUUID())], limit)).toBe(true);
  expect(await pool.claim([lease()], { ...limit, workflowId: randomUUID() })).toBe(true);
  await pool.release(winners[0]!);
  const next = lease();
  expect(await pool.claim([next], limit)).toBe(true);
  await pool.extend(next.holderId, new Date(now - 1));
  expect(await pool.claim([lease()], limit)).toBe(true);
});
