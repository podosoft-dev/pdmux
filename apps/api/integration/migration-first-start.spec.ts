import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { DataSource, type DataSourceOptions } from "typeorm";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { migrationSet } from "../src/database/migration-files";
import { assertMigrationsApplied, SchemaNotCurrentError } from "../src/database/schema-readiness";

if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this destructive fixture only through bun run test:migrations");
}

// Every round is a fresh empty database: the state of a first deploy. Before the
// readiness check stopped creating the ledger, 4 of 10 rounds with two worker-like
// starters failed on a duplicate catalog row; with three pollers it fails sooner.
const ROUNDS = 10;
const CHECKERS = 3;

/** Polls readiness like the API and the worker until the migrator settles; only "not current yet" may fail. */
async function checkUntil(source: DataSource, settled: () => boolean): Promise<void> {
  do {
    try {
      await assertMigrationsApplied(source);
    } catch (error: unknown) {
      if (!(error instanceof SchemaNotCurrentError)) throw error;
    }
  } while (!settled());
}

/** migrate:all for one database, through the runner a deploy uses. */
async function migrateAll(database: string): Promise<string | null> {
  const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], {
    cwd: join(__dirname, ".."), env: { ...process.env, POSTGRES_DB: database }, stdout: "pipe", stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  return code === 0 ? null : `migrate:all exited ${code}: ${stderr.slice(-1_000)}`;
}

function reason(outcome: PromiseSettledResult<unknown>): string[] {
  if (outcome.status === "fulfilled") return [];
  return [outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)];
}

describe("[TC-PDADMIN-061] first deploy on an empty database", () => {
  it("[TC-PDADMIN-070] runs two migration commands once each while the API and worker check readiness", async () => {
    const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
    const admin = new DataSource({ ...base, entities: [], migrations: [] } as DataSourceOptions);
    await admin.initialize();
    const expected = migrationSet().files.length;
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const database = `pdmux_first_start_${round}`;
        await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
        await admin.query(`CREATE DATABASE "${database}"`);
        const options = { ...base, database } as DataSourceOptions;
        const checkers = Array.from({ length: CHECKERS }, () => createAppDataSource(options));
        try {
          await Promise.all(checkers.map((source) => source.initialize()));
          let settled = false;
          const migrating = Promise.all([migrateAll(database), migrateAll(database)]).then((failures) => {
            expect(failures).toEqual([null, null]);
          }).finally(() => { settled = true; });
          const outcomes = await Promise.allSettled([migrating, ...checkers.map((source) => checkUntil(source, () => settled))]);
          expect({ round, failures: outcomes.flatMap(reason) }).toEqual({ round, failures: [] });

          const [ledger] = await checkers[0].query<Array<{ rows: number; names: number }>>(
            `SELECT count(*)::int AS "rows", count(DISTINCT "name")::int AS "names" FROM "migrations"`,
          );
          expect(ledger).toEqual({ rows: expected, names: expected });
          const tables = checkers[0].entityMetadatas.map((entity) => entity.tablePath);
          const missing = await checkers[0].query<Array<{ table: string }>>(
            `SELECT "table" FROM unnest($1::text[]) AS "table" WHERE to_regclass(quote_ident("table")) IS NULL`,
            [tables],
          );
          expect({ round, missing }).toEqual({ round, missing: [] });
          await assertMigrationsApplied(checkers[0]);
        } finally {
          await Promise.all(checkers.map((source) => source.isInitialized ? source.destroy() : undefined));
          await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
        }
      }
    } finally {
      await admin.destroy();
    }
  }, 600_000);
});
