import { beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { DataSource, type DataSourceOptions } from "typeorm";

import { validateEnv } from "../src/config/env.validation";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { applicationDataSourceOptions } from "../src/database/application-database";
import { runHarnesses, type RunHarness } from "../src/workflows/agent-run.fixture";
import { engineFlow, HOST } from "../src/workflows/engine.fixture";

/**
 * A PostgreSQL whose default isolation is not the one the product is written for: an administrator can set it for the server, the database
 * or the role. Under a stricter one the later of two writes that meet is refused (40001), and SQLite has no such thing.
 * Run by `bun run test:migrations` against its own PostgreSQL; it makes databases of its own.
 */
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this fixture only through bun run test:migrations: it needs the gate's throwaway PostgreSQL");
}
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;
const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
const migrated = `pdmux_isolation_${randomUUID().replaceAll("-", "")}`;

async function admin(...statements: string[]): Promise<void> {
  const source = await new DataSource({ ...base, entities: [], migrations: [] } as DataSourceOptions).initialize();
  try {
    for (const statement of statements) await source.query(statement);
  } finally {
    await source.destroy();
  }
}

/** A database of its own, as the product's migrations make it, with `isolation` as its default. */
async function database(isolation: string, options: DataSourceOptions = base): Promise<DataSource> {
  const name = `${migrated}_${randomUUID().slice(0, 8)}`;
  await admin(`CREATE DATABASE "${name}" TEMPLATE "${migrated}"`, `ALTER DATABASE "${name}" SET default_transaction_isolation = '${isolation}'`);
  return createAppDataSource({ ...options, database: name } as DataSourceOptions).initialize();
}

beforeAll(async () => {
  await admin(`CREATE DATABASE "${migrated}"`);
  const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, ".."), env: { ...process.env, POSTGRES_DB: migrated }, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
});

describe.each(["repeatable read", "serializable"])("a database whose default isolation is %s", (isolation) => {
  it.each([
    ["the API", applicationDataSourceOptions(base, validateEnv(process.env))],
    ["the worker", base],
  ])("[TC-PDAUTO-686] gives %s connections that read what is committed, each of them", async (_name, options) => {
    const db = await database(isolation, options);
    try {
      // All at once, so that the pool opens one after another; each says it of a statement by itself.
      const said = await Promise.all(Array.from({ length: 5 }, () => db.query("SELECT current_setting('transaction_isolation') AS level, pg_backend_pid() AS pid, pg_sleep(0.2)") as Promise<Array<{ level: string; pid: number }>>));
      expect(new Set(said.map(([row]) => row!.pid)).size).toBeGreaterThan(1);
      expect([...new Set(said.map(([row]) => row!.level))]).toEqual(["read committed"]);
      // A transaction that names none.
      const level = await db.transaction((manager) => manager.query<Array<{ transaction_isolation: string }>>("SHOW transaction_isolation"));
      expect(level).toEqual([{ transaction_isolation: "read committed" }]);
    } finally {
      await db.destroy();
    }
  });

  const made = runHarnesses(() => database(isolation));
  const command = (id: string): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id } });
  // The host has two command slots. A third step would still be queued, without a dispatch id.
  const COMMANDS = ["one", "two"];
  /** From here on a row is written slowly, so that whoever else writes it meets this write. */
  const slowly = async (h: RunHarness, table: string): Promise<void> => {
    await h.versions().query(`CREATE FUNCTION slowly() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.1); RETURN NEW; END $$`);
    await h.versions().query(`CREATE TRIGGER slowly AFTER UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION slowly()`);
  };
  const answer = (commandId: string) => ({ commandId, exitCode: 0, stdout: "done\n", stderr: "", truncated: false, timedOut: false, code: null, message: "" });

  it("[TC-PDAUTO-686] does not stop a run whose steps end at the same moment", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([...COMMANDS.map(command), command("after")], COMMANDS.flatMap((id): Array<[string, string]> => [["start", id], [id, "after"]]), {}));
    const steps = await h.steps(runId);
    await slowly(h, "workflow_runs");
    for (const id of COMMANDS) {
      const commandId = steps.get(id)?.dispatchId;
      if (!commandId) throw new Error(`Command ${id} did not start`);
      expect(await h.engine.takeExecResult(HOST, answer(commandId))).toBe(true);
    }
    // Each of them moves the run on.
    await h.rush();
    const after = (await h.steps(runId)).get("after");
    expect(after?.status).toBe("waiting");
    if (!after?.dispatchId) throw new Error("The next command did not start");
    expect(await h.engine.takeExecResult(HOST, answer(after.dispatchId))).toBe(true);
    await h.rush();
    expect(await h.run(runId)).toMatchObject({ status: "succeeded", code: null });
  });

  it("[TC-PDAUTO-686] loses no answer that comes while its step is being written", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([command("one")], [["start", "one"]]));
    const { id, dispatchId, updatedAt } = (await h.steps(runId)).get("one")!;
    await slowly(h, "workflow_steps");
    const { steps } = h.engine["deps"].repos;
    // Another server's look at the step, which is not committed yet as the answer is written.
    const look = steps.update({ id }, { wakes: () => '"wakes" + 1', updatedAt });
    await Bun.sleep(40);
    expect(await h.engine.takeExecResult(HOST, answer(dispatchId!))).toBe(true);
    await look;
    await h.drain();
    expect((await h.steps(runId)).get("one")).toMatchObject({ status: "succeeded", output: { exitCode: 0, stdout: "done\n" } });
    expect((await h.run(runId)).status).toBe("succeeded");
  });
});
