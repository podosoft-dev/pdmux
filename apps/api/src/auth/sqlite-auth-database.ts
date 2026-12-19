import type { Database, SQLQueryBindings } from "bun:sqlite";
import { Kysely, SqliteDialect, type SqliteDatabase } from "kysely";

/** A `bun:sqlite` database as Kysely's SQLite dialect calls it: parameters arrive as one array. */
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

export interface SqliteAuthDatabase {
  db: Kysely<object>;
  type: "sqlite";
  transaction: false;
}

/**
 * Better Auth's `database` option for SQLite, with its transactions turned off.
 *
 * Given the plain handle, Better Auth keeps one transaction open over a whole
 * sign-up, while the API writes to the same file through its own connection.
 * The transaction looks the address up and then hashes the password. A write by
 * anything else in between makes its snapshot stale, and storing the user fails
 * with SQLITE_BUSY_SNAPSHOT, which no busy timeout waits out. Once the user is
 * stored it holds the write lock over several awaits, and a connection of this
 * process that waits for the lock blocks the only thread, so the transaction
 * cannot end before that connection's busy timeout.
 *
 * Every statement is therefore stored on its own: an action that fails halfway
 * keeps what it stored until then.
 */
export function sqliteAuthDatabase(database: Database): SqliteAuthDatabase {
  return {
    db: new Kysely<object>({ dialect: new SqliteDialect({ database: kyselyDatabase(database) }) }),
    type: "sqlite",
    transaction: false,
  };
}
