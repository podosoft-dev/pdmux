import { AsyncLocalStorage } from "node:async_hooks";
import type { SQL, TransactionSQL } from "bun";

// SQLite lets one connection write at a time. A write that meets another
// connection's open transaction gets SQLITE_BUSY, and `PRAGMA busy_timeout`
// waits for the lock by sleeping on the thread. The connections of this process
// share that one thread, so the transaction being waited for cannot end in the
// meantime: the server stands still until the timeout and the write is refused
// all the same. The functions here wait on a timer instead and try again, so
// every connection of the server keeps its busy timeout at 0.
//
// `Database` already waits this way. A connection that an application opens
// itself, such as TypeORM's, calls `beginSqliteTransaction` for BEGIN IMMEDIATE
// and `whileSqliteBusy` for a statement outside a transaction. TypeORM sets a busy
// timeout of five seconds unless its options say `timeout: 0`.

/** How long a write waits for SQLite's write lock before it is refused. */
export const SQLITE_BUSY_LIMIT_MS = 5_000;

const RETRY_DELAYS_MS = [1, 2, 5, 10];
// An attempt costs up to 13 microseconds, so this bounds what any number of
// waiting writes takes of the thread to about an eighth.
const RETRY_DELAY_PER_WAITER_MS = 0.1;

/**
 * A write that SQLite still refused after the limit. The usual cause is a write
 * that waits for itself: code inside an open transaction of another connection,
 * such as TypeORM's, awaits a write on `database.sql` or `jobs.enqueue()`. The
 * write cannot start before the transaction ends, and the transaction does not end
 * before the write. Make that write after the transaction has ended, or through the
 * transaction itself. The callback of `database.sql.begin()` is no such case: what
 * it calls on `database.sql` is part of its transaction.
 */
export class SqliteBusyError extends Error {
  readonly code = "SQLITE_BUSY";

  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "SqliteBusyError";
  }
}

// Transactions open at once. One of them can write; the others read, or are beginning.
const MAX_TRANSACTION_CONNECTIONS = 8;

/** Refuses a transaction for which no connection is free. It waits for one as for a lock. */
class NoFreeConnection extends Error {
  readonly code = "SQLITE_BUSY";
}

function stillLocked(limitMs: number, cause: unknown): SqliteBusyError {
  if (cause instanceof NoFreeConnection) {
    return new SqliteBusyError(
      `All ${MAX_TRANSACTION_CONNECTIONS} connections for transactions were still in use after ${limitMs} ms. ` +
        "Keep transactions short, those that only read too, or open fewer at once",
      cause,
    );
  }
  return new SqliteBusyError(
    `SQLite was still locked by another transaction after ${limitMs} ms. ` +
      "A write awaited inside that transaction waits for itself: make it after the transaction has ended",
    cause,
  );
}

/**
 * Outside WAL mode, such as on a file system that does not support it, a COMMIT
 * also needs every reader gone for a moment. Bun rolls a refused one back, and the
 * callback may not run twice, so only the caller can begin again.
 */
function commitRefused(cause: unknown): SqliteBusyError {
  return new SqliteBusyError(
    "SQLite refused to commit the transaction because another connection was reading, and nothing of it is stored: " +
      "begin it again. This happens only when the database is not in WAL mode",
    cause,
  );
}

/** Whether SQLite refused a statement because of a lock, also when TypeORM wraps the error. */
export function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, driverError } = error as { code?: unknown; driverError?: unknown };
  if (typeof code === "string") return code.startsWith("SQLITE_BUSY");
  return driverError !== undefined && isSqliteBusy(driverError);
}

// The writes sleeping until their next attempt, the longest asleep first. Nothing
// is held here: it only says whom to wake.
const sleeping = new Set<() => void>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const wake = (): void => {
      clearTimeout(timer);
      sleeping.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    sleeping.add(wake);
  });
}

function retryDelay(attempts: number): number {
  const delay = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1] ?? 0;
  return Math.max(delay, sleeping.size * RETRY_DELAY_PER_WAITER_MS);
}

/**
 * Runs `attempt` again while SQLite refuses it because of a lock, for up to
 * `limitMs`, without blocking the thread. Rejects with `SqliteBusyError` after that.
 *
 * `attempt` must be one statement outside a transaction: a refused one stored
 * nothing, so it may run again. Never pass a whole transaction, whose earlier
 * steps would run twice; pass its BEGIN to `beginSqliteTransaction`.
 */
export async function whileSqliteBusy<T>(
  attempt: () => T | Promise<T>,
  limitMs: number = SQLITE_BUSY_LIMIT_MS,
): Promise<T> {
  const started = performance.now();
  for (let attempts = 1; ; attempts += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof SqliteBusyError || !isSqliteBusy(error)) throw error;
      const left = limitMs - (performance.now() - started);
      if (left <= 0) throw stillLocked(limitMs, error);
      await sleep(Math.min(left, retryDelay(attempts)));
    }
  }
}

let turn: Promise<void> | undefined;

/** Wakes every sleeping write and resolves once each has had its attempt. */
function letOthersWrite(): Promise<void> {
  turn ??= new Promise((resolve) => {
    setImmediate(() => {
      turn = undefined;
      resolve();
    });
    for (const wake of [...sleeping]) wake();
  });
  return turn;
}

/**
 * Runs `begin`, which must execute BEGIN IMMEDIATE, again while SQLite refuses it
 * because of a lock. IMMEDIATE takes the write lock at once, so no later statement
 * of the transaction is refused. A plain BEGIN takes it at the first write, which
 * then fails with SQLITE_BUSY_SNAPSHOT when something else was stored since the
 * transaction first read, and only the whole transaction could be repeated.
 *
 * A transaction that begins right after another leaves no turn of the event loop
 * in which a timer could fire, so a loop of them would keep every waiting write
 * out. The waiting writes therefore go first.
 */
export async function beginSqliteTransaction<T>(
  begin: () => T | Promise<T>,
  limitMs: number = SQLITE_BUSY_LIMIT_MS,
): Promise<T> {
  if (sleeping.size > 0) await letOthersWrite();
  return whileSqliteBusy(begin, limitMs);
}

// Set on a query before it runs, and again on the one that repeats it.
const QUERY_MODES = ["raw", "simple", "values"] as const;

// Where a `;` ends no statement: 'text', "name", `name`, [name], and comments.
const QUOTED_OR_COMMENT = /'[^']*'|"[^"]*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;

/** Whether `text` may hold more than one statement; the statements of a trigger count too. */
function severalStatements(text: string): boolean {
  return /;\s*[^\s;]/.test(text.replace(QUOTED_OR_COMMENT, " "));
}

/** Where a query runs: on an open transaction, or outside, which calls `run` on `main` once it may. */
interface Route {
  main: SQL;
  transaction: () => SQL | undefined;
  outside: (run: () => Promise<unknown>) => Promise<unknown>;
}

/**
 * The query `build` makes. Bun builds a query without running it, and the same
 * object can be nested in another query as a fragment, so this changes only the
 * members that run it. Where it runs is decided then, not when it is built.
 */
function waitingQuery(build: (sql: SQL) => unknown, { main, transaction, outside }: Route): unknown {
  const query = build(main);
  // `sql(values)` makes an insert or list helper, not a query.
  if (!(query instanceof Promise)) return query;
  const modes = new Set<(typeof QUERY_MODES)[number]>();
  const members = query as Promise<unknown> & Record<(typeof QUERY_MODES)[number] | "cancel", () => unknown>;
  const runFirst = members.then;
  const cancelFirst = members.cancel;
  let first = true;
  let cancelled = false;
  let result: Promise<unknown> | undefined;
  const copyOn = (sql: SQL): Promise<unknown> => {
    const copy = build(sql) as typeof members;
    for (const mode of modes) copy[mode]();
    // Bun then rejects it without running it, as it does the first one.
    if (cancelled) copy.cancel();
    return new Promise((resolve, reject) => void copy.then(resolve, reject));
  };
  const run = (): Promise<unknown> => {
    if (result) return result;
    const inside = transaction();
    result = inside ? copyOn(inside) : outside(() => {
      if (!first) return copyOn(main);
      first = false;
      return new Promise((resolve, reject) => void runFirst.call(query, resolve, reject));
    });
    return result;
  };
  const define = (name: string, value: unknown): void => {
    Object.defineProperty(query, name, { configurable: true, writable: true, value });
  };
  for (const mode of QUERY_MODES) {
    const set = members[mode];
    define(mode, () => {
      modes.add(mode);
      set.call(query);
      return query;
    });
  }
  define("cancel", () => {
    cancelled = true;
    return cancelFirst.call(query);
  });
  const start = (): unknown => {
    void run();
    return query;
  };
  define("execute", start);
  define("run", start);
  define("then", (...handlers: Parameters<Promise<unknown>["then"]>) => run().then(...handlers));
  define("catch", (...handlers: Parameters<Promise<unknown>["catch"]>) => run().catch(...handlers));
  define("finally", (...handlers: Parameters<Promise<unknown>["finally"]>) => run().finally(...handlers));
  return query;
}

/** When to look whether the thread runs, after a transaction has begun. */
const STALL_LOOK_MS = 500;
/** How late that look is when something has stopped the thread. */
const STALL_MS = 1_000;
let stallReported = false;

/**
 * Says once when the whole API stood still while a transaction was open. That is what
 * a busy timeout on another connection of this process does, and nothing else tells:
 * its write is refused with the same SQLITE_BUSY that it would get without one.
 * Returns what ends the look.
 */
function lookForStall(): () => void {
  if (stallReported) return () => undefined;
  const due = performance.now() + STALL_LOOK_MS;
  let looked = false;
  const look = (): void => {
    if (looked) return;
    looked = true;
    const late = performance.now() - due;
    if (late < STALL_MS || stallReported) return;
    stallReported = true;
    console.warn(
      `[database] The API stood still for more than ${Math.floor(late / 1_000)} s while a transaction was open. ` +
        "The usual cause is a SQLite connection of the application that waits with PRAGMA busy_timeout, which stops the thread: " +
        "set it to 0 (with TypeORM, the option timeout: 0). " +
        "See https://github.com/podosoft-dev/podokit/blob/main/docs/providers.md#a-sqlite-connection-of-your-own",
    );
  };
  const timer = setTimeout(look, STALL_LOOK_MS);
  timer.unref();
  return () => {
    clearTimeout(timer);
    // A transaction can end before the timer gets its turn after the pause.
    if (performance.now() > due) look();
  };
}

type TransactionCallback = (tx: TransactionSQL) => unknown;

/** A transaction whose callback runs, or a savepoint of one for a `begin` inside it. */
interface OpenTransaction {
  readonly tx: TransactionSQL;
  /** The transaction that a savepoint is in. */
  readonly outer?: OpenTransaction;
  /** False once the callback has settled. */
  open: boolean;
  /** The last `begin` inside it; they run one after another. */
  inner: Promise<unknown>;
}

/** Begins a transaction on `sql` and resolves once BEGIN went through, with what the transaction then comes to. */
function beginOn(sql: SQL, mode: string, callback: TransactionCallback): Promise<{ done: Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    let committing = false;
    const done: Promise<unknown> = sql.begin(mode, async (tx) => {
      resolve({ done });
      const result = await callback(tx);
      committing = true;
      return result;
    }).catch((error: unknown) => {
      throw committing && isSqliteBusy(error) ? commitRefused(error) : error;
    });
    // Only a refused BEGIN is still unanswered here; a later failure belongs to `done`.
    done.catch(reject);
  });
}

// Settings that SQLite keeps for a connection, not in the file. A transaction's
// connection takes them over from the one for single statements.
const CONNECTION_SETTINGS = ["foreign_keys", "synchronous", "cache_size", "temp_store", "recursive_triggers"];

/** Refuses an attempt as SQLite does, so that it waits and is made again. */
function locked(): Error {
  return Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
}

/**
 * Keeps the statements made outside a transaction out of every transaction. SQLite
 * has no say in who makes a statement: whatever runs on a connection while it has a
 * transaction open is part of that transaction, and is gone when it is rolled back.
 *
 * Each transaction therefore runs on a connection of its own, which `open` makes,
 * and single statements keep `main`. In WAL mode they then read what is stored
 * without waiting, however long a transaction takes; queueing them behind it on one
 * connection would stop every read of the API as well. A write waits for the lock.
 *
 * An in-memory database exists in one connection only, so without `open` the
 * transactions share `main`, and every statement waits for an open one to end.
 *
 * What the callback of a transaction calls on `database.sql` is made inside it,
 * though, and belongs to it: a function that the callback awaits, such as
 * `jobs.enqueue()`, would otherwise wait for the lock its own caller holds. The
 * async context tells the two apart, so it also holds for code the callback
 * started and does not await, until the callback has settled.
 */
class SqliteConnections {
  private readonly context = new AsyncLocalStorage<OpenTransaction>();
  /** The connections `open` made, each with the `settings` it took over. */
  private readonly forTransactions = new Map<SQL, number>();
  private readonly idle: SQL[] = [];
  private readonly shared: boolean;
  /** Counts the PRAGMAs run on `main`, any of which may have changed a setting. */
  private settings = 0;
  /** Open transactions that keep out the statements which cannot run beside one. */
  private blocking = 0;
  private statements = 0;

  constructor(private readonly main: SQL, private readonly open?: () => SQL) {
    this.shared = open === undefined;
  }

  /** Says that a PRAGMA has run on `main`. */
  settingsChanged(): void {
    this.settings += 1;
  }

  /** Runs a single statement, again while SQLite refuses it. */
  statement<T>(run: () => Promise<T>): Promise<T> {
    return whileSqliteBusy(() => this.outside(run, this.shared));
  }

  /** Runs what must not run twice, once no transaction of `begin` is in its way. */
  async once<T>(run: () => Promise<T>): Promise<T> {
    // The promise is wrapped so that only the wait before it is repeated.
    const { result } = await whileSqliteBusy(() => ({ result: this.outside(run, true) }));
    return result;
  }

  /** The transaction whose callback the caller runs in, while that is open. */
  transaction(): OpenTransaction | undefined {
    let transaction = this.context.getStore();
    while (transaction && !transaction.open) transaction = transaction.outer;
    return transaction;
  }

  async begin(mode: string, callback: TransactionCallback): Promise<unknown> {
    const outer = this.transaction();
    if (outer) return this.beginInside(outer, callback);
    const blocks = this.shared || !/^deferred$/i.test(mode);
    let endLook = (): void => undefined;
    const { connection, done } = await beginSqliteTransaction(async () => {
      if (this.shared && (this.blocking > 0 || this.statements > 0)) throw locked();
      // Before anything is awaited, so that no statement starts in between.
      if (blocks) this.blocking += 1;
      let taken: SQL | undefined;
      try {
        taken = await this.take();
        return {
          connection: taken,
          ...await beginOn(taken, mode, (tx) => {
            if (!this.shared) endLook = lookForStall();
            return this.within(tx, callback);
          }),
        };
      } catch (error) {
        if (blocks) this.blocking -= 1;
        if (taken) this.giveBack(taken, isSqliteBusy(error));
        throw error;
      }
    });
    let intact = false;
    try {
      const result = await done;
      intact = true;
      return result;
    } finally {
      endLook();
      if (blocks) this.blocking -= 1;
      this.giveBack(connection, intact);
    }
  }

  async close(...options: Parameters<SQL["close"]>): Promise<void> {
    const connections = [this.main, ...this.forTransactions.keys()];
    this.forTransactions.clear();
    this.idle.length = 0;
    await Promise.all(connections.map((connection) => connection.close(...options)));
  }

  /**
   * A `begin` inside a transaction is a savepoint of it: its failure takes back only
   * what it did, and what it stored is kept when the transaction commits. SQLite
   * nests savepoints, so two begun at once run one after the other.
   */
  private beginInside(outer: OpenTransaction, callback: TransactionCallback): Promise<unknown> {
    const result = outer.inner.then(() => outer.tx.savepoint((tx) =>
      // Bun gives a savepoint `savepoint()` as well, but its older types do not say so.
      this.within(tx as TransactionSQL, callback, outer)));
    outer.inner = result.catch(() => undefined);
    return result;
  }

  /** Runs `callback`, whose calls on `database.sql` are part of `tx` until it has settled. */
  private within(tx: TransactionSQL, callback: TransactionCallback, outer?: OpenTransaction): Promise<unknown> {
    const transaction: OpenTransaction = { tx, outer, open: true, inner: Promise.resolve() };
    return this.context.run(transaction, async () => {
      try {
        const result = await callback(tx);
        // Bun waits for the queries of an array before it commits.
        return Array.isArray(result) ? await Promise.all(result) : result;
      } finally {
        // A `begin` inside that the callback did not await is not cut off half way.
        for (let last; last !== transaction.inner;) {
          last = transaction.inner;
          await last;
        }
        transaction.open = false;
      }
    });
  }

  private outside<T>(run: () => Promise<T>, waitsForTransactions: boolean): Promise<T> {
    if (waitsForTransactions && this.blocking > 0) throw locked();
    this.statements += 1;
    return run().finally(() => { this.statements -= 1; });
  }

  private async take(): Promise<SQL> {
    if (!this.open) return this.main;
    let connection = this.idle.pop();
    if (!connection) {
      if (this.forTransactions.size >= MAX_TRANSACTION_CONNECTIONS) {
        throw new NoFreeConnection("every connection for a transaction is in use");
      }
      connection = this.open();
      this.forTransactions.set(connection, -1);
    }
    try {
      await this.takeOverSettings(connection);
      return connection;
    } catch (error) {
      this.discard(connection);
      throw error;
    }
  }

  private async takeOverSettings(connection: SQL): Promise<void> {
    const { settings } = this;
    if (this.forTransactions.get(connection) === settings) return;
    for (const setting of CONNECTION_SETTINGS) {
      const [[value]] = await this.main.unsafe(`PRAGMA ${setting}`).values();
      await connection.unsafe(`PRAGMA ${setting} = ${value}`);
    }
    // Closed meanwhile when it is no longer there.
    if (this.forTransactions.has(connection)) this.forTransactions.set(connection, settings);
  }

  private giveBack(connection: SQL, intact: boolean): void {
    if (this.shared) return;
    // A failed transaction's connection goes, so that nothing its rollback may have left stays open.
    if (intact && this.forTransactions.has(connection)) this.idle.push(connection);
    else this.discard(connection);
  }

  private discard(connection: SQL): void {
    this.forTransactions.delete(connection);
    void connection.close().catch(() => undefined);
  }
}

/**
 * Stands in for a Bun `SQL` on SQLite and passes every call through. A statement
 * refused because of a lock waits and runs again, and `sql.begin` takes the write
 * lock at its start, so nothing inside it is refused and its callback runs once.
 * A transaction that only reads can leave the lock alone: `sql.begin("deferred", …)`.
 * A transaction holds what its callback calls, on its own handle or on this `SQL`.
 *
 * `open` makes another connection to the same file; leave it out for an in-memory
 * database (see `SqliteConnections`).
 *
 * A text with several statements, and a file, are not repeated: when a later
 * statement is refused, the earlier ones are already stored.
 */
export function waitingSqlite(main: SQL, open?: () => SQL): SQL {
  const connections = new SqliteConnections(main, open);
  const begin = (...args: [TransactionCallback] | [string, TransactionCallback]): Promise<unknown> =>
    args.length === 1 ? connections.begin("immediate", args[0]) : connections.begin(...args);
  const transaction = (): SQL | undefined => connections.transaction()?.tx;
  const query = (text: string, build: (sql: SQL) => unknown): unknown =>
    waitingQuery(build, {
      main,
      transaction,
      outside: async (run) => {
        const result = await (severalStatements(text) ? connections.once(run) : connections.statement(run));
        if (/\bPRAGMA\b/i.test(text)) connections.settingsChanged();
        return result;
      },
    });
  const file = (build: (sql: SQL) => unknown): unknown =>
    waitingQuery(build, {
      main,
      transaction,
      outside: async (run) => {
        const result = await connections.once(run);
        connections.settingsChanged();
        return result;
      },
    });
  return new Proxy(main, {
    apply: (_target, _thisArg, args: unknown[]) => {
      const [strings] = args;
      const text = Array.isArray(strings) && "raw" in strings ? strings.join("?") : "";
      return query(text, (sql) => Reflect.apply(sql, undefined, args));
    },
    get: (target, key) => {
      if (key === "begin" || key === "transaction") return begin;
      if (key === "close" || key === "end" || key === Symbol.asyncDispose) return connections.close.bind(connections);
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key === "unsafe" || key === "file") {
        return (...args: unknown[]) => {
          const build = (sql: SQL): unknown => Reflect.apply(sql[key], sql, args);
          return key === "file" ? file(build) : query(String(args[0]), build);
        };
      }
      return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
    },
  });
}
