import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { BetterAuthOptions } from "better-auth";
import { Kysely, SqliteDialect, type SqliteDatabase } from "kysely";

type AuthDatabase = BetterAuthOptions["database"];

/** Bun's SQLite as Kysely's dialect calls it, which hands a statement its parameters as one array. */
function kyselyDatabase(database: Database): SqliteDatabase {
  return {
    close: () => database.close(),
    prepare: (sql) => {
      const statement = database.prepare<unknown, SQLQueryBindings[]>(sql);
      const bindings = (parameters: readonly unknown[]): SQLQueryBindings[] => parameters as SQLQueryBindings[];
      return {
        reader: statement.columnNames.length > 0,
        all: (parameters) => statement.all(...bindings(parameters)),
        run: (parameters) => statement.run(...bindings(parameters)),
        iterate: (parameters) => statement.iterate(...bindings(parameters)),
      };
    },
  };
}

/**
 * The database option of Better Auth, with its transactions turned off on SQLite.
 *
 * ⚠ ON SQLITE A TRANSACTION MUST NOT WAIT FOR ANYTHING. Better Auth turns transactions on for a
 * plain SQLite handle and keeps one open over a whole sign-up, while the API writes to the same file
 * over other connections in the same process. It looks the address up and then hashes the password:
 * when anything else writes in between, the snapshot is stale and storing the user fails with
 * SQLITE_BUSY_SNAPSHOT, which no busy timeout waits out. Once the user is stored it holds the write
 * lock over several awaits: a connection that waits for the lock blocks the only thread, so the
 * transaction cannot end and the API stands still for the whole busy timeout.
 *
 * Each statement is then stored on its own, so a sign-up that fails after its user was stored leaves
 * the user behind. PostgreSQL, where both are safe, keeps its transactions.
 */
export function authDatabaseOption(database: AuthDatabase): AuthDatabase {
  if (!(database instanceof Database)) return database;
  return {
    db: new Kysely<object>({ dialect: new SqliteDialect({ database: kyselyDatabase(database) }) }),
    type: "sqlite",
    transaction: false,
  };
}
