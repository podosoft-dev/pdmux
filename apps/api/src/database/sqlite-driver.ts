import { Database as BunDatabase, type SQLQueryBindings, type Statement } from "bun:sqlite";
import {
  type ColumnType,
  DataSource,
  type QueryRunner,
  type TableColumn,
} from "typeorm";
import { BetterSqlite3Driver } from "typeorm/driver/better-sqlite3/BetterSqlite3Driver.js";
import { BetterSqlite3QueryRunner } from "typeorm/driver/better-sqlite3/BetterSqlite3QueryRunner.js";
import { QueryRunnerAlreadyReleasedError } from "typeorm/error/QueryRunnerAlreadyReleasedError.js";
import type { ColumnMetadata } from "typeorm/metadata/ColumnMetadata.js";
import { ApplyValueTransformers } from "typeorm/util/ApplyValueTransformers.js";
import { beginSqliteTransaction, whileSqliteBusy } from "./sqlite-wait";

interface DatabaseOptions {
  readonly readonly?: boolean;
  readonly fileMustExist?: boolean;
  readonly timeout?: number;
}

interface StatementResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

function binding(value: unknown): SQLQueryBindings {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    ArrayBuffer.isView(value)
  ) return ArrayBuffer.isView(value) ? value as NodeJS.TypedArray : value;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, string | bigint | NodeJS.TypedArray | number | boolean | null>;
  }
  throw new TypeError(`Unsupported SQLite binding: ${typeof value}`);
}

class BunStatementAdapter {
  readonly reader: boolean;

  constructor(private readonly statement: Statement<Record<string, unknown>, SQLQueryBindings[]>) {
    this.reader = statement.columnNames.length > 0;
  }

  all(...parameters: unknown[]): Record<string, unknown>[] {
    return this.statement.all(...parameters.map(binding));
  }

  run(...parameters: unknown[]): StatementResult {
    return this.statement.run(...parameters.map(binding));
  }
}

/** What TypeORM says to begin a transaction that is not inside another. */
const BEGIN = "BEGIN TRANSACTION";

/** Exposes Bun's built-in SQLite implementation through the small synchronous
 * surface TypeORM's better-sqlite3 query runner expects. */
export class BunSqliteDatabaseAdapter {
  private readonly database: BunDatabase;

  constructor(path: string, options: DatabaseOptions = {}) {
    this.database = new BunDatabase(path, {
      readonly: options.readonly ?? false,
      create: !(options.readonly || options.fileMustExist),
      strict: true,
    });
    if (options.timeout !== undefined) this.database.run(`PRAGMA busy_timeout = ${options.timeout}`);
  }

  prepare(query: string): BunStatementAdapter {
    return new BunStatementAdapter(
      this.database.prepare<Record<string, unknown>, SQLQueryBindings[]>(query),
    );
  }

  pragma(source: string): Record<string, unknown>[] {
    return this.database.query<Record<string, unknown>, []>(`PRAGMA ${source}`).all();
  }

  /** Takes back the transaction the connection is in, if it is in one: SQLite ends one itself on a full disk. */
  takeBack(): void {
    if (this.database.inTransaction) this.database.run("ROLLBACK");
  }

  close(): void {
    this.database.close();
  }
}

function sqliteDate(value: unknown): unknown {
  if (!(value instanceof Date)) return value;
  return value.toISOString().replace("T", " ").replace("Z", "");
}

function hydratedDate(value: unknown): unknown {
  if (value instanceof Date || typeof value === "number") return new Date(value);
  if (typeof value !== "string") return value;
  const normalized = /^\d{4}-\d{2}-\d{2} /.test(value) ? `${value.replace(" ", "T")}Z` : value;
  return new Date(normalized);
}

function parsedJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  return JSON.parse(value) as unknown;
}

/** The columns this driver stores itself rather than through the base driver. */
function mapped(column: ColumnMetadata): boolean {
  return column.isArray || column.type === "jsonb" || column.type === "timestamptz";
}

/** The turns on the one connection, in the order they were asked for. */
class ConnectionTurns {
  private last: Promise<void> = Promise.resolve();

  /** Resolves when everyone before is done, with what ends this turn. */
  async take(): Promise<() => void> {
    const before = this.last;
    let end = (): void => undefined;
    this.last = new Promise((resolve) => { end = resolve; });
    await before;
    return end;
  }
}

/**
 * One user of the one SQLite connection: a query has its turn for itself, and a transaction from its BEGIN to its
 * end, as a PostgreSQL transaction has a connection of its own. TypeORM gives every caller the same runner here, so
 * two transactions of one moment (two steps claiming a place, a `save()` beside them) both said BEGIN, and what
 * others wrote during a transaction that was rolled back was rolled back with it.
 *
 * The rest of the API writes to the same file through connections of its own: `database.sql` (settings, jobs,
 * notifications) and the sign-in library. What is refused because one of them holds the write lock is asked again on
 * a timer (`sqlite-wait.ts`), and the turn is given back until then, so that whoever only reads is not kept waiting.
 *
 * ⚠ WHAT RUNS INSIDE A TRANSACTION USES ONLY THE MANAGER IT IS GIVEN. Awaiting another repository there waits for
 * this very transaction to end, for good; on PostgreSQL it waits for a connection of the pool in the same way.
 */
class PdmuxSqliteQueryRunner extends BetterSqlite3QueryRunner {
  /** Ends this runner's turn; set while its transaction is open. */
  private endTurn: (() => void) | null = null;
  /** The queries of that transaction which are not done. */
  private readonly inside = new Set<Promise<unknown>>();

  constructor(driver: PdmuxSqliteDriver, private readonly turns: ConnectionTurns, statements: Map<string, unknown>) {
    super(driver);
    // Prepared statements belong to the connection, and a runner of its own per call would prepare each one again.
    Reflect.set(this, "stmtCache", statements);
  }

  override async query(query: string, parameters?: unknown[], useStructuredResult?: boolean): ReturnType<BetterSqlite3QueryRunner["query"]> {
    if (this.endTurn) {
      const asked = this.ask(query, parameters, useStructuredResult);
      this.inside.add(asked);
      try {
        return await asked;
      } finally {
        this.inside.delete(asked);
      }
    }
    return whileSqliteBusy(() => this.inTurn(() => super.query(query, parameters, useStructuredResult)));
  }

  /** Runs one statement of this runner's own transaction. */
  private async ask(query: string, parameters?: unknown[], useStructuredResult?: boolean): ReturnType<BetterSqlite3QueryRunner["query"]> {
    if (query === BEGIN) {
      // `startTransaction` has begun it already.
      if (this.isReleased) throw new QueryRunnerAlreadyReleasedError();
      return undefined;
    }
    // Where the file system has no WAL mode a reader keeps a COMMIT out. Its transaction stays open, so it can be asked again.
    if (query === "COMMIT") return whileSqliteBusy(() => super.query(query, parameters, useStructuredResult));
    return super.query(query, parameters, useStructuredResult);
  }

  /** Runs `work` in a turn of its own. */
  private async inTurn<T>(work: () => Promise<T>): Promise<T> {
    const end = await this.turns.take();
    try {
      return await work();
    } finally {
      end();
    }
  }

  override async startTransaction(isolationLevel?: Parameters<BetterSqlite3QueryRunner["startTransaction"]>[0]): Promise<void> {
    // One inside this runner's own transaction is a savepoint of it, in the same turn.
    if (this.endTurn) return super.startTransaction(isolationLevel);
    // ⚠ IMMEDIATE, NOT TYPEORM'S PLAIN BEGIN: that one takes the write lock at its first write, and where another
    // connection stored something since the transaction first read, SQLite refuses that write for good.
    await beginSqliteTransaction(async () => {
      const end = await this.turns.take();
      try {
        await super.query("BEGIN IMMEDIATE");
        this.endTurn = end;
      } catch (error: unknown) {
        end();
        throw error;
      }
    });
    try {
      await super.startTransaction(isolationLevel);
    } catch (error: unknown) {
      // Where BEGIN went through and what listens to it failed, the rollback that follows ends the turn.
      if (this.transactionDepth === 0 || this.isReleased) this.leave();
      throw error;
    }
  }

  override async commitTransaction(): Promise<void> {
    await super.commitTransaction();
    // ⚠ A COMMIT THAT FAILED KEEPS THE TURN: its transaction is still open, and the rollback that follows ends it.
    if (!this.isTransactionActive) this.leave();
  }

  override async rollbackTransaction(): Promise<void> {
    const outermost = this.transactionDepth <= 1;
    try {
      await super.rollbackTransaction();
    } finally {
      // Also where the rollback fails: SQLite had ended the transaction itself, on a full disk for one.
      if (outermost) this.leave();
    }
  }

  /**
   * ⚠ A RUNNER MAY BE RELEASED WITH ITS TRANSACTION OPEN. Of two transactions inside one, begun together, TypeORM
   * gives both the same savepoint, and when one fails it takes back neither, nor the one around them. The turn kept
   * then would keep every later query of the process waiting. As on a PostgreSQL pool, a runner that was released runs
   * nothing more: a part still at work would write outside the transaction it was in.
   */
  override async release(): Promise<void> {
    this.isReleased = true;
    await Promise.allSettled(this.inside);
    this.leave();
    await super.release();
  }

  /** Gives the turn back, if this runner has it, with no transaction left open for the next caller to be in. */
  private leave(): void {
    if (!this.endTurn) return;
    try {
      (this.driver.databaseConnection as BunSqliteDatabaseAdapter).takeBack();
    } finally {
      this.endTurn();
      this.endTurn = null;
    }
  }
}

/** Keeps PostgreSQL entity metadata as the server source of truth while mapping
 * its JSONB, timestamptz, and array storage to portable SQLite columns. */
export class PdmuxSqliteDriver extends BetterSqlite3Driver {
  private readonly turns = new ConnectionTurns();
  private readonly statements = new Map<string, unknown>();

  constructor(connection: DataSource) {
    super(connection);
    this.supportedDataTypes.push("jsonb", "timestamptz");
  }

  /** A runner for each caller, as a pooled driver gives, all on the one connection (`PdmuxSqliteQueryRunner`). */
  override createQueryRunner(): QueryRunner {
    return new PdmuxSqliteQueryRunner(this, this.turns, this.statements);
  }

  /**
   * ⚠ NO BUSY TIMEOUT ONCE THE DATABASE IS OPEN. TypeORM asks for five seconds, and SQLite waits them by sleeping on the
   * server's one thread, where the transaction it waits for cannot end: the API stood still, and the write was refused
   * after that all the same. The runners wait on a timer.
   */
  override async connect(): Promise<void> {
    await super.connect();
    (this.databaseConnection as BunSqliteDatabaseAdapter).pragma("busy_timeout = 0");
  }

  override async disconnect(): Promise<void> {
    this.statements.clear();
    await super.disconnect();
  }

  override normalizeType(column: {
    type?: ColumnType;
    length?: number | string;
    precision?: number | null;
    scale?: number;
  }): string {
    if (column.type === "jsonb") return "text";
    if (column.type === "timestamptz") return "datetime";
    return super.normalizeType(column);
  }

  override createFullType(column: TableColumn): string {
    if (column.isGenerated && column.generationStrategy === "increment") return "integer";
    if (column.isArray || column.type === "jsonb") return "text";
    if (column.type === "timestamptz") return "datetime";
    return super.createFullType(column);
  }

  // ⚠ THE BASE DRIVER APPLIES A COLUMN'S TRANSFORMER, AND THESE OVERRIDES DO NOT REACH IT for the columns they map
  // themselves, so they apply it here: a transformer on a `jsonb` column (`WELL_FORMED_JSON`) runs on SQLite too.
  override preparePersistentValue(value: unknown, columnMetadata: ColumnMetadata): unknown {
    if (!mapped(columnMetadata)) return super.preparePersistentValue(value, columnMetadata);
    const given: unknown = columnMetadata.transformer ? ApplyValueTransformers.transformTo(columnMetadata.transformer, value) : value;
    if (given === null || given === undefined) return given;
    if (columnMetadata.type === "timestamptz") return sqliteDate(given);
    return JSON.stringify(given);
  }

  override prepareHydratedValue(value: unknown, columnMetadata: ColumnMetadata): unknown {
    if (!mapped(columnMetadata)) return super.prepareHydratedValue(value, columnMetadata);
    const read: unknown = value === null || value === undefined ? value : columnMetadata.type === "timestamptz" ? hydratedDate(value) : parsedJson(value);
    return columnMetadata.transformer ? ApplyValueTransformers.transformFrom(columnMetadata.transformer, read) : read;
  }

  override normalizeDefault(columnMetadata: ColumnMetadata): string | undefined {
    const raw = typeof columnMetadata.default === "function"
      ? columnMetadata.default()
      : columnMetadata.default;
    if (typeof raw === "string") {
      if (/^now\(\)$/i.test(raw)) return "CURRENT_TIMESTAMP";
      if (columnMetadata.isArray) {
        if (raw === "'{}'") return "'[]'";
        const entries = [...raw.matchAll(/'((?:''|[^'])*)'/g)].map((match) => match[1]?.replaceAll("''", "'") ?? "");
        if (entries.length > 0) return `'${JSON.stringify(entries).replaceAll("'", "''")}'`;
      }
      if (columnMetadata.type === "jsonb") return raw.replace(/::jsonb$/i, "");
    }
    return super.normalizeDefault(columnMetadata);
  }
}

export function installPdmuxSqliteDriver(source: DataSource): DataSource {
  source.driver = new PdmuxSqliteDriver(source);
  return source;
}
