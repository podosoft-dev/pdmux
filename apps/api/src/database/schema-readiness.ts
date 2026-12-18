import type { DataSource } from "typeorm";
import { assertMigrationsLoaded, migrationName, migrationSet, type MigrationSet } from "./migration-files";

type MigrationSource = Pick<DataSource, "options" | "migrations" | "query">;

/** The database answered, and its schema is not the one this build expects. */
export class SchemaNotCurrentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaNotCurrentError";
  }
}

let buildMigrations: MigrationSet | undefined;

function quoted(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * The loaded migrations the ledger does not list. Reads only: TypeORM's
 * `showMigrations()` creates the ledger table when it is missing, and on a first
 * deploy the API, the worker and `migrate:all` start at the same moment, so that
 * check-then-create raced the migrator's own and one of them failed on a duplicate
 * catalog row. Only the migrator creates the ledger.
 */
async function pendingMigrationNames(source: MigrationSource, table: string): Promise<string[]> {
  // The name comes from configuration and is quoted as a literal, not bound.
  const [ledger] = await source.query<Array<{ present: boolean }>>(
    `SELECT to_regclass('${table.replaceAll("'", "''")}') IS NOT NULL AS "present"`,
  );
  const applied = ledger?.present
    ? new Set((await source.query<Array<{ name: string }>>(`SELECT "name" FROM ${table}`)).map((row) => row.name))
    : new Set<string>();
  return source.migrations.map(migrationName).filter((name) => !applied.has(name));
}

/** Never mark a PostgreSQL process ready against a schema older than its code. */
export async function assertMigrationsApplied(
  source: MigrationSource,
  migrations?: MigrationSet,
): Promise<void> {
  if (source.options.type !== "postgres") return;
  migrations ??= buildMigrations ??= migrationSet();
  if (migrations.files.length === 0) {
    throw new SchemaNotCurrentError("Application migration list is empty");
  }
  try {
    assertMigrationsLoaded(source.migrations, migrations);
  } catch (error: unknown) {
    throw new SchemaNotCurrentError(error instanceof Error ? error.message : String(error));
  }
  const table = [source.options.schema, source.options.migrationsTableName ?? "migrations"]
    .flatMap((part) => part ? [quoted(part)] : [])
    .join(".");
  if ((await pendingMigrationNames(source, table)).length > 0) {
    throw new SchemaNotCurrentError(
      "Application database has pending migrations; run bun run migrate:all before starting the API or worker",
    );
  }
}

export async function initializeApplicationDataSource(source: DataSource): Promise<void> {
  await source.initialize();
  try {
    await assertMigrationsApplied(source);
  } catch (error: unknown) {
    await source.destroy();
    throw error;
  }
}
