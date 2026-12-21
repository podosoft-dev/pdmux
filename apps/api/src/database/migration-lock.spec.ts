import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { join } from "node:path";
import { Client } from "pg";
import { validateEnv } from "../config/env.validation";
import { PROVIDERS } from "../config/providers";
import { databaseUrl } from "./database";
import { withMigrationLock } from "./migration-lock";

const API = join(__dirname, "../..");
const WAITING = "Waiting for another migration command on this database to end\n";
const LOST =
  "Lost the connection that keeps other migration commands waiting; one that starts now can run beside this one\n";
const named = PROVIDERS.database === "postgres" && Boolean(process.env.DATABASE_URL || process.env.POSTGRES_HOST);

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Collects what is written to stderr until the test ends. */
function stderr(): string[] {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation((text) => {
    lines.push(String(text));
    return true;
  });
  cleanups.push(() => spy.mockRestore());
  return lines;
}

// Runs against the PostgreSQL the app's environment names (DATABASE_URL or
// POSTGRES_HOST, as in .env); skipped when neither is set. The last test makes and
// drops a table of its own.
describe.skipIf(!named)("the lock of a migration run in PostgreSQL", () => {
  const env = validateEnv(process.env);

  it("lets a second run start after the first has ended, and says once that it waits", async () => {
    const lines = stderr();
    const order: string[] = [];
    let entered = (): void => undefined;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const first = withMigrationLock(env, async () => {
      entered();
      await Bun.sleep(700);
      order.push("first ended");
    });
    await inside;
    await Promise.all([first, withMigrationLock(env, async () => { order.push("second started"); })]);
    expect(order).toEqual(["first ended", "second started"]);
    expect(lines).toEqual([WAITING]);
  });

  it("is free again after a run that failed", async () => {
    await expect(withMigrationLock(env, () => Promise.reject(new Error("broken migration")))).rejects.toThrow("broken migration");
    const lines = stderr();
    expect(await withMigrationLock(env, () => Promise.resolve("ran"))).toBe("ran");
    expect(lines).toEqual([]);
  });

  it("is free again after the process that held it was killed", async () => {
    const script = `
      const { validateEnv } = await import("./src/config/env.validation.ts");
      const { withMigrationLock } = await import("./src/database/migration-lock.ts");
      await withMigrationLock(validateEnv(process.env), async () => {
        console.log("locked");
        await Bun.sleep(60_000);
      });`;
    const child = Bun.spawn([process.execPath, "--eval", script], { cwd: API, stdout: "pipe", stderr: "inherit" });
    const { value } = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toContain("locked");
    const lines = stderr();
    const second = withMigrationLock(env, () => Promise.resolve("ran"));
    await Bun.sleep(300);
    child.kill("SIGKILL");
    expect(await second).toBe("ran");
    expect(lines).toEqual([WAITING]);
  });

  it("says that its connection was lost, and takes the lock again before the next step", async () => {
    const lines = stderr();
    const admin = new Client({ connectionString: databaseUrl(env) });
    await admin.connect();
    cleanups.push(() => admin.end());
    const order: string[] = [];
    let second: Promise<unknown> | undefined;
    await withMigrationLock(env, async (lock) => {
      order.push("first step");
      const { rowCount } = await admin.query(`
        SELECT pg_terminate_backend(pid) FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 1886350955 AND objid = 2 AND granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
      expect(rowCount).toBe(1);
      for (let waited = 0; lines.length === 0 && waited < 1_000; waited += 10) await Bun.sleep(10);
      expect(lines).toEqual([LOST]);
      // Another command gets the lock now, and the next step waits for it.
      let entered = (): void => undefined;
      const inside = new Promise<void>((resolve) => { entered = resolve; });
      second = withMigrationLock(env, async () => {
        entered();
        await Bun.sleep(400);
        order.push("second command");
      });
      await inside;
      await lock.keep();
      order.push("next step");
      // Held again: a third command waits.
      await lock.keep();
      const { rows } = await admin.query("SELECT pg_try_advisory_xact_lock(1886350955, 2) AS free");
      expect(rows).toEqual([{ free: false }]);
    });
    await second;
    expect(order).toEqual(["first step", "second command", "next step"]);
    expect(lines).toEqual([LOST, WAITING]);
  });

  it("does not stop the running command from building an index concurrently while another waits", async () => {
    const lines = stderr();
    const table = `migration_lock_${crypto.randomUUID().replaceAll("-", "")}`;
    const client = new Client({ connectionString: databaseUrl(env) });
    await client.connect();
    cleanups.push(async () => {
      await client.query(`DROP TABLE IF EXISTS ${table}`);
      await client.end();
    });
    // A database may default to a level that keeps a snapshot for a whole transaction.
    const url = new URL(databaseUrl(env));
    url.searchParams.set("options", "-c default_transaction_isolation=serializable");
    const strict = { ...env, DATABASE_URL: url.href };
    let second: Promise<string> | undefined;
    const first = withMigrationLock(strict, async () => {
      await client.query(`CREATE TABLE ${table} (id integer)`);
      second = withMigrationLock(strict, () => Promise.resolve("ran"));
      while (lines.length === 0) await Bun.sleep(10);
      await client.query(`CREATE INDEX CONCURRENTLY ON ${table} (id)`);
    });
    await first;
    expect(await second).toBe("ran");
  });
});
