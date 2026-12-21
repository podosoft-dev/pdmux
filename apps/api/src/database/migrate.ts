import { Database as SqliteDatabase } from "bun:sqlite";
import type { DatabaseProviderName } from "@podosoft/podokit-runtime";
import { validateEnv } from "../config/env.validation";
import { assertModulesSupportProviders } from "../config/provider-selection";
import { PROVIDERS } from "../config/providers";
import { databaseUrl, migrationFailureText, sqliteDatabasePath } from "./database";
import {
  assertMigrationsLoaded,
  loadMigrations,
  migrationCount,
  migrationName,
  migrationSet,
  reportApplied,
} from "./migration-files";
import { withMigrationLock } from "./migration-lock";
import { revertLatestSqliteMigration, runSqliteMigrations } from "./sqlite-migrator";

function databaseProvider(): DatabaseProviderName {
  return PROVIDERS.database;
}

/** Prints the migrations this build runs, one name per line, without a database. */
async function list(): Promise<void> {
  const set = migrationSet();
  const loaded = await loadMigrations(set);
  for (const { migration } of loaded) process.stdout.write(`${migrationName(migration)}\n`);
  process.stderr.write(`${migrationCount(loaded.length)} in ${set.directory}\n`);
}

async function migratePostgres(): Promise<void> {
  const { appDataSource: dataSource, appMigrations } = await import("./data-source.js");
  await dataSource.initialize();
  try {
    assertMigrationsLoaded(dataSource.migrations, appMigrations);
    if (process.argv.includes("--revert")) await dataSource.undoLastMigration({ transaction: "all" });
    else reportApplied((await dataSource.runMigrations()).map((migration) => migration.name));
  } finally {
    await dataSource.destroy();
  }
}

async function migrate(): Promise<void> {
  assertModulesSupportProviders(PROVIDERS);
  const env = validateEnv(process.env);
  if (databaseProvider() !== "sqlite") return withMigrationLock(env, migratePostgres);
  const database = new SqliteDatabase(sqliteDatabasePath(databaseUrl(env)), { create: true });
  try {
    if (process.argv.includes("--revert")) await revertLatestSqliteMigration(database);
    else reportApplied(await runSqliteMigrations(database));
  } finally {
    database.close();
  }
}

void (process.argv.includes("--list") ? list() : migrate()).catch((error: unknown) => {
  process.stderr.write(`Migration failed: ${migrationFailureText(error)}\n`);
  process.exitCode = 1;
});
