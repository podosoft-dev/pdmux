import { Database as SqliteDatabase } from "bun:sqlite";
import type { MigrationInterface, QueryRunner } from "typeorm";
import { loadMigrations, migrationSet } from "./migration-files";
import { beginSqliteTransaction, isSqliteBusy, whileSqliteBusy } from "./sqlite-wait";

/** How long a step waits for another process to finish writing, such as another migration command. */
const BUSY_LIMIT_MS = 60_000;

export interface SqliteMigrationDefinition {
  timestamp: number;
  migration: MigrationInterface;
}

interface AppliedMigration {
  id: number;
  timestamp: number;
  name: string;
}

async function discoverMigrations(): Promise<SqliteMigrationDefinition[]> {
  return loadMigrations(migrationSet());
}

function queryRunner(database: SqliteDatabase): QueryRunner {
  return {
    connection: { options: { type: "better-sqlite3" } },
    query: (sql: string): Promise<unknown> => Promise.resolve(database.run(sql)),
  } as unknown as QueryRunner;
}

let saidWaiting = false;

/** Makes `step` say, once for the process, that it has to wait. */
function sayingWhenBusy<T>(step: () => T): () => T {
  return () => {
    try {
      return step();
    } catch (error) {
      if (!saidWaiting && isSqliteBusy(error)) {
        saidWaiting = true;
        process.stderr.write("Waiting for another process to finish writing to the SQLite database\n");
      }
      throw error;
    }
  };
}

/**
 * Runs `step`, a single statement or a function that is one whole transaction
 * without an `await`, once no other process holds the write lock. Waits up to a
 * minute and says once that it waits.
 */
export function whenSqliteIsFree<T>(step: () => T): Promise<T> {
  return whileSqliteBusy(sayingWhenBusy(step), BUSY_LIMIT_MS);
}

/**
 * Runs `step` in a transaction that holds the write lock from its start, waiting
 * up to a minute for it. Two migration commands take turns that way, so a step
 * looks inside its transaction at what is still to do.
 */
export async function inSqliteMigrationTransaction<T>(database: SqliteDatabase, step: () => T | Promise<T>): Promise<T> {
  await beginSqliteTransaction(sayingWhenBusy(() => void database.run("BEGIN IMMEDIATE")), BUSY_LIMIT_MS);
  try {
    const result = await step();
    // Until the file is in WAL mode, a command that only looks whether it is free
    // refuses this COMMIT. SQLite keeps the transaction open then, so it is tried again.
    await whenSqliteIsFree(() => void database.run("COMMIT"));
    return result;
  } catch (error) {
    // SQLite ends the transaction itself after some errors, such as a full disk.
    if (database.inTransaction) database.run("ROLLBACK");
    throw error;
  }
}

async function prepare(database: SqliteDatabase): Promise<void> {
  await whenSqliteIsFree(() => database.run("PRAGMA journal_mode = WAL"));
  database.run("PRAGMA foreign_keys = ON");
  await whenSqliteIsFree(() => database.run(`
    CREATE TABLE IF NOT EXISTS "migrations" (
      "id" integer PRIMARY KEY AUTOINCREMENT,
      "timestamp" bigint NOT NULL,
      "name" text NOT NULL UNIQUE
    )
  `));
}

function migrationName(migration: MigrationInterface): string {
  if (typeof migration.name !== "string" || migration.name.length === 0) {
    throw new Error("SQLite migration classes must declare a non-empty name");
  }
  return migration.name;
}

/** Applies every pending migration in timestamp order and returns the names it applied. */
export async function runSqliteMigrations(
  database: SqliteDatabase,
  supplied?: readonly SqliteMigrationDefinition[],
): Promise<string[]> {
  await prepare(database);
  const definitions = supplied ? [...supplied] : await discoverMigrations();
  definitions.sort((left, right) => left.timestamp - right.timestamp);
  const applied = database.query<{ name: string }, [string]>('SELECT "name" FROM "migrations" WHERE "name" = ?1');
  const runner = queryRunner(database);
  const ran: string[] = [];
  for (const definition of definitions) {
    const name = migrationName(definition.migration);
    if (applied.get(name)) continue;
    await inSqliteMigrationTransaction(database, async () => {
      // Another migration command may have applied it while this one waited.
      if (applied.get(name)) return;
      await definition.migration.up(runner);
      database.query(
        'INSERT INTO "migrations" ("timestamp", "name") VALUES (?1, ?2)',
      ).run(definition.timestamp, name);
      ran.push(name);
    });
  }
  return ran;
}

export async function revertLatestSqliteMigration(
  database: SqliteDatabase,
  supplied?: readonly SqliteMigrationDefinition[],
): Promise<boolean> {
  await prepare(database);
  const definitions = supplied ? [...supplied] : await discoverMigrations();
  const runner = queryRunner(database);
  return inSqliteMigrationTransaction(database, async () => {
    const latest = database.query<AppliedMigration, []>(
      'SELECT "id", "timestamp", "name" FROM "migrations" ORDER BY "id" DESC LIMIT 1',
    ).get();
    if (!latest) return false;
    const definition = definitions.find((item) => migrationName(item.migration) === latest.name);
    if (!definition) throw new Error(`Cannot find SQLite migration ${latest.name} to revert`);
    await definition.migration.down(runner);
    database.query('DELETE FROM "migrations" WHERE "id" = ?1').run(latest.id);
    return true;
  });
}
