import type { Database, SQLQueryBindings } from "bun:sqlite";
import {
  CompiledQuery,
  type DatabaseConnection,
  Kysely,
  type QueryResult,
  SqliteAdapter,
  type SqliteDatabase,
  SqliteDialect,
  SqliteDriver,
} from "kysely";
import { beginSqliteTransaction, whileSqliteBusy } from "../database/sqlite-wait";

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

/** One caller's use of the handle: a single statement, or a transaction from its BEGIN to its end. */
class SqliteSession implements DatabaseConnection {
  /** Lets the other callers go on; set while this caller has a transaction open. */
  endTransaction?: () => void;

  constructor(private readonly driver: WaitingSqliteDriver) {}

  executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
    const run = (): Promise<QueryResult<R>> => this.driver.handle.executeQuery<R>(query);
    return this.endTransaction ? run() : whileSqliteBusy(() => this.driver.outsideTransactions(run));
  }

  async *streamQuery<R>(query: CompiledQuery, chunkSize: number): AsyncIterableIterator<QueryResult<R>> {
    const stream = (): AsyncIterableIterator<QueryResult<R>> => this.driver.handle.streamQuery<R>(query, chunkSize);
    yield* this.endTransaction ? stream() : await this.driver.outsideTransactions(stream);
  }
}

/**
 * Kysely's SQLite driver, except that a statement refused because another
 * connection holds the write lock waits and runs again. Kysely lets one caller at
 * a time use the handle, waiting included, so every session lookup would wait
 * behind one sign-up. Here only an open transaction keeps the other callers away.
 */
class WaitingSqliteDriver extends SqliteDriver {
  private opened?: DatabaseConnection;
  private transaction?: Promise<void>;

  get handle(): DatabaseConnection {
    if (!this.opened) throw new Error("The authentication database is not open");
    return this.opened;
  }

  /** Calls `run` once no caller has a transaction open, with nothing in between. */
  async outsideTransactions<T>(run: () => T | Promise<T>): Promise<T> {
    while (this.transaction) await this.transaction;
    return run();
  }

  override async init(...options: Parameters<SqliteDriver["init"]>): Promise<void> {
    await super.init(...options);
    this.opened = await super.acquireConnection();
  }

  override acquireConnection(): Promise<DatabaseConnection> {
    return Promise.resolve(new SqliteSession(this));
  }

  override releaseConnection(): Promise<void> {
    return Promise.resolve();
  }

  override beginTransaction(session: SqliteSession): Promise<void> {
    return beginSqliteTransaction(() => this.outsideTransactions(async () => {
      this.transaction = new Promise((resolve) => {
        session.endTransaction = (): void => {
          session.endTransaction = undefined;
          this.transaction = undefined;
          resolve();
        };
      });
      try {
        await session.executeQuery(CompiledQuery.raw("begin immediate"));
      } catch (error) {
        session.endTransaction?.();
        throw error;
      }
    }));
  }

  override async commitTransaction(session: SqliteSession): Promise<void> {
    // Refused outside WAL mode while another connection reads. It leaves the transaction
    // open, so it may run again, and after the limit the rollback that follows ends it.
    await whileSqliteBusy(() => super.commitTransaction(session));
    session.endTransaction?.();
  }

  override async rollbackTransaction(session: SqliteSession): Promise<void> {
    try {
      await super.rollbackTransaction(session);
    } finally {
      session.endTransaction?.();
    }
  }
}

/** Says that callers may share the handle, which `WaitingSqliteDriver` arranges itself. */
class SharedSqliteAdapter extends SqliteAdapter {
  override get supportsMultipleConnections(): boolean {
    return true;
  }
}

class WaitingSqliteDialect extends SqliteDialect {
  constructor(private readonly database: SqliteDatabase) {
    super({ database });
  }

  override createDriver(): SqliteDriver {
    return new WaitingSqliteDriver({ database: this.database });
  }

  override createAdapter(): SqliteAdapter {
    return new SharedSqliteAdapter();
  }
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
 * with SQLITE_BUSY_SNAPSHOT, which no waiting mends. Once the user is stored it
 * holds the write lock over several awaits, and every other write waits for it.
 *
 * Every statement is therefore stored on its own: an action that fails halfway
 * keeps what it stored until then. A statement that meets another connection's
 * transaction waits for it, for up to five seconds and without blocking the
 * server (see ../database/sqlite-wait.ts).
 */
export function sqliteAuthDatabase(database: Database): SqliteAuthDatabase {
  return {
    db: new Kysely<object>({ dialect: new WaitingSqliteDialect(kyselyDatabase(database)) }),
    type: "sqlite",
    transaction: false,
  };
}
