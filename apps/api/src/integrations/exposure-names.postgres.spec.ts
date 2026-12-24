import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DataSource } from "typeorm";
import { ExposureNames } from "./exposure-names";

/**
 * Two API replicas and one name, on a real PostgreSQL. Runs when `PDMUX_TEST_POSTGRES_URL` names a server;
 * it takes advisory locks only and makes no table.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const pools: DataSource[] = [];

/** One replica: its own pool, of two connections, and its own turns. */
async function replica(idleLimit = "0"): Promise<{ db: DataSource; names: ExposureNames }> {
  const db = new DataSource({ type: "postgres", url: SERVER, poolSize: 2, extra: { options: `-c idle_in_transaction_session_timeout=${idleLimit}` } });
  await db.initialize();
  pools.push(db);
  return { db, names: new ExposureNames(db, {}) };
}

describe.skipIf(!SERVER)("[TC-PDEXTERNAL-013] an exposure name between API replicas", () => {
  let a: Awaited<ReturnType<typeof replica>>;
  let b: Awaited<ReturnType<typeof replica>>;
  beforeAll(async () => { [a, b] = [await replica(), await replica()]; });
  afterAll(async () => { for (const pool of pools) await pool.destroy(); });

  it("is held by one replica until its work is done, and another name does not wait", async () => {
    const order: string[] = [];
    let finish!: () => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const first = a.names.hold("one.example.com", async () => {
      started();
      await new Promise<void>((resolve) => { finish = resolve; });
      order.push("first done");
    });
    await running;
    await b.names.hold("two.example.com", async () => { order.push("other name"); });
    const second = b.names.hold("one.example.com", async () => { order.push("second"); });
    // Until the second is seen to wait for the lock, or has gone past it.
    for (let turn = 0; turn < 200 && !order.includes("second"); turn += 1) {
      const [row] = await a.db.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
      if (row.n > 0) break;
      await Bun.sleep(10);
    }
    finish();
    await Promise.all([first, second]);
    expect(order).toEqual(["other name", "first done", "second"]);
  });

  it("is held past the server's idle limit while the provider answers slowly", async () => {
    const strict = await replica("50");
    expect(await strict.names.hold("slow.example.com", async () => {
      await Bun.sleep(300);
      return "done";
    })).toBe("done");
  });

  it("leaves the pool a connection however many ask at once", async () => {
    let done = 0;
    await Promise.all(Array.from({ length: 6 }, (_, n) => a.names.hold(`n${n}.example.com`, async () => {
      await a.db.query("SELECT pg_sleep(0.02)");
      done += 1;
    })));
    expect(done).toBe(6);
  }, 5_000);
});
