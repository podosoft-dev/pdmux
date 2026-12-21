import { SQL } from "bun";
import type { DatabaseProviderName } from "@podosoft/podokit-runtime";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AppEnv } from "../config/env.validation";
import { PROVIDERS } from "../config/providers";
import { answersOnNewConnection, PoolGuard } from "./pool-guard";
import { assertNoFormerSqliteFile, isSqliteUrl, sqliteFile } from "./sqlite-file";
import { waitingSqlite } from "./sqlite-wait";

function selectedDatabaseProvider(): DatabaseProviderName {
  return PROVIDERS.database;
}

/**
 * The URL of the app's database. Everything that opens the database asks for it
 * here first, so this is also where a SQLite URL whose accounts are in the file it
 * named before is refused; see `assertNoFormerSqliteFile`.
 */
export function databaseUrl(env: AppEnv, provider: DatabaseProviderName = selectedDatabaseProvider()): string {
  if (env.DATABASE_URL) {
    if (provider === "sqlite" && !isSqliteUrl(env.DATABASE_URL)) {
      throw new Error("DATABASE_URL must use sqlite:, file:, or :memory: for the SQLite provider");
    }
    if (provider === "postgres" && isSqliteUrl(env.DATABASE_URL)) {
      throw new Error("DATABASE_URL must use postgres: for the PostgreSQL provider");
    }
    if (provider === "sqlite" && env.SQLITE_IGNORE_FORMER_FILE !== "true") assertNoFormerSqliteFile(env.DATABASE_URL);
    return env.DATABASE_URL;
  }
  if (provider === "sqlite") {
    const path = resolve(env.SQLITE_PATH);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return `sqlite://${path}`;
  }
  const username = encodeURIComponent(env.POSTGRES_USER);
  const password = encodeURIComponent(env.POSTGRES_PASSWORD);
  const database = encodeURIComponent(env.POSTGRES_DB);
  return `postgres://${username}:${password}@${env.POSTGRES_HOST}:${env.POSTGRES_PORT}/${database}`;
}

/**
 * The file a SQLite URL names, read as Bun's `SQL` reads the URL, so that the
 * migrations and the authentication database use the file that the API opens.
 * Creates the folder it is in.
 */
export function sqliteDatabasePath(url: string): string {
  const path = sqliteFile(url);
  if (path !== ":memory:") mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
  return path;
}

export interface PostgresPoolOptions {
  max: number;
  connectionTimeout: number;
  idleTimeout: number;
}

/** Bun SQL takes these timeouts in seconds; the environment sets milliseconds. */
export function postgresPoolOptions(env: AppEnv): PostgresPoolOptions {
  return {
    max: env.DB_POOL_MAX,
    connectionTimeout: env.DB_CONNECT_TIMEOUT_MS / 1000,
    idleTimeout: env.DB_IDLE_TIMEOUT_MS / 1000,
  };
}

// Bun SQL and pg report a database that cannot be reached, a connection that
// could not be opened or taken from a full pool in time, or a query the server
// did not answer in time, with these shapes.
const UNAVAILABLE_SQL_CODES = new Set([
  "ERR_POSTGRES_CONNECTION_TIMEOUT",
  "ERR_POSTGRES_CONNECTION_REFUSED",
  "ERR_POSTGRES_CONNECTION_FAILED",
  "ERR_POSTGRES_CONNECTION_CLOSED",
]);
const UNAVAILABLE_PG_MESSAGES = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
  "Connection terminated unexpectedly",
  // The client was ended, for example by a pool replacement, while a query waited.
  "Connection terminated",
  "Client was closed and is not queryable",
  "Client has encountered a connection error and is not queryable",
  "Query read timeout",
]);
// Socket and host lookup errors from a pg client whose server is gone or
// unreachable. Bun reports a lookup timeout as ETIMEOUT, Node as EAI_AGAIN.
const UNAVAILABLE_SOCKET_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ENOTFOUND",
  "ETIMEOUT",
  "EAI_AGAIN",
]);
// SQLSTATEs for a server shutting down or refusing connections (class 57P) and
// for broken connections (class 08); pg reports them as `code`, Bun SQL as `errno`.
const UNAVAILABLE_SQLSTATES = new Set(["57P01", "57P02", "57P03"]);

function unavailableSqlState(value: unknown): boolean {
  return typeof value === "string" && (UNAVAILABLE_SQLSTATES.has(value) || /^08[0-9A-Z]{3}$/.test(value));
}

function signalsUnavailable(error: Error): boolean {
  if (error instanceof SQL.PostgresError) {
    if (UNAVAILABLE_SQL_CODES.has(error.code) || unavailableSqlState(error.errno)) return true;
  } else {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && (UNAVAILABLE_SOCKET_CODES.has(code) || unavailableSqlState(code))) return true;
  }
  return UNAVAILABLE_PG_MESSAGES.has(error.message);
}

// Bounds the walk over wrapped errors, which may form a cycle.
const MAX_WRAPPED_ERRORS = 16;

/** Whether an error, or one it wraps, means the database is unavailable rather than the request being wrong. */
export function isDatabaseUnavailable(error: unknown): boolean {
  return anyWrappedError(error, signalsUnavailable);
}

const ERROR_CODE = /^[A-Z0-9_]{2,40}$/;

function codeOf(error: Error): string {
  const { errno, code } = error as { errno?: unknown; code?: unknown };
  // Bun SQL keeps the SQLSTATE in `errno` and its own name in `code`; pg has either in `code`.
  for (const value of [errno, code]) if (typeof value === "string" && ERROR_CODE.test(value)) return value;
  return "no code";
}

/**
 * A short line for an error that means the database could not be reached, or
 * undefined for any other error. The driver's own message names the database's
 * address and port, so a command prints this line in its place.
 */
export function databaseUnreachableText(error: unknown): string | undefined {
  let code: string | undefined;
  anyWrappedError(error, (candidate) => {
    if (!signalsUnavailable(candidate)) return false;
    code = codeOf(candidate);
    return true;
  });
  return code === undefined ? undefined : `the database could not be reached (${code})`;
}

// Codes Node and Bun give a failed TLS handshake or certificate check.
const TLS_ERROR_CODE = /^(ERR_TLS_|ERR_SSL_|ERR_POSTGRES_TLS|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/;

/** An error about the connection itself: opening a socket, looking up the host, or TLS. */
function signalsConnectionFailure(error: Error): boolean {
  const fields = error as { syscall?: unknown; address?: unknown; port?: unknown; host?: unknown; hostname?: unknown; code?: unknown };
  if (fields.syscall === "connect" || fields.syscall === "getaddrinfo") return true;
  if (fields.address !== undefined || fields.port !== undefined || fields.host !== undefined || fields.hostname !== undefined) {
    return true;
  }
  return typeof fields.code === "string" && TLS_ERROR_CODE.test(fields.code);
}

const SQLSTATE = /^[0-9A-Z]{5}$/;

// PostgreSQL's messages for refusing a connection name the role, the database or
// the client's address, so these SQLSTATEs get a fixed reason instead: class 28
// (no pg_hba.conf entry, a role that does not exist or may not log in, a wrong
// password), 3D000 (the database does not exist), 53300 (too many connections,
// for the server, a role or a database), and 42501 (no CONNECT privilege on the
// database; a migration's statement raises it too, and its message may name the
// database as well).
const REFUSAL_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^28[0-9A-Z]{3}$/, "the database refused the login"],
  [/^3D000$/, "the database to connect to does not exist"],
  [/^53300$/, "the database has no free connection"],
  [/^42501$/, "the database denied a permission"],
];

/**
 * The fixed reason for a PostgreSQL error that refuses a connection, or undefined.
 * Any error the server marks FATAL or PANIC ends the session, which is how it
 * answers every refusal while a connection opens (such as a database that is not
 * accepting connections, 55000), so it gets a fixed reason too. pg reports the
 * SQLSTATE as `code`, Bun SQL as `errno`; both report `severity`.
 */
function refusalReason(error: Error): string | undefined {
  const { errno, code, severity } = error as { errno?: unknown; code?: unknown; severity?: unknown };
  const state = [errno, code].find((value): value is string => typeof value === "string" && SQLSTATE.test(value));
  if (state === undefined) return undefined;
  const listed = REFUSAL_REASONS.find(([pattern]) => pattern.test(state));
  if (listed) return listed[1];
  return severity === "FATAL" || severity === "PANIC" ? "the database refused the connection" : undefined;
}

/**
 * The line a migration command prints when it fails: a short reason and the error
 * code. An error about reaching or connecting to the database (a socket, a host
 * lookup, TLS), the server refusing the connection (a login, a database that does
 * not exist, no free connection, a denied permission), or one wrapping such an
 * error, gets a fixed sentence, because the message for those names the host, the
 * role or the database. Any other error, such as a migration's own SQL error,
 * keeps its message. The error object itself is never printed.
 */
export function migrationFailureText(error: unknown): string {
  const unreachable = databaseUnreachableText(error);
  if (unreachable) return unreachable;
  let refusal: string | undefined;
  anyWrappedError(error, (candidate) => {
    const reason = refusalReason(candidate);
    if (reason === undefined) return false;
    refusal = `${reason} (${codeOf(candidate)})`;
    return true;
  });
  if (refusal !== undefined) return refusal;
  let code: string | undefined;
  anyWrappedError(error, (candidate) => {
    if (!signalsConnectionFailure(candidate)) return false;
    code = codeOf(candidate);
    return true;
  });
  if (code !== undefined) return `the connection to the database failed (${code})`;
  if (!(error instanceof Error)) return typeof error === "string" ? error : "unknown error";
  const errorCode = codeOf(error);
  return errorCode === "no code" ? error.message : `${error.message} (${errorCode})`;
}

// SQLSTATE 22P02 (invalid_text_representation): PostgreSQL could not read a
// value as its column's type, such as `x` compared with a uuid column. The value
// came with the request, so the request is wrong. Bun SQL reports the state as
// `errno` on SQL.PostgresError; pg reports it as `code` on its DatabaseError,
// and TypeORM's QueryFailedError copies that `code` and keeps the original as
// `driverError` (measured with PostgreSQL 16, Bun SQL, pg 8.23, TypeORM 0.3.31).
// SQLite stores such a value without an error, so nothing matches there.
const INVALID_TEXT_REPRESENTATION = "22P02";

function signalsInvalidText(error: Error): boolean {
  if (error instanceof SQL.PostgresError) return error.errno === INVALID_TEXT_REPRESENTATION;
  return (error as { code?: unknown }).code === INVALID_TEXT_REPRESENTATION;
}

/** Whether an error, or one it wraps, is PostgreSQL refusing a request value for its type (SQLSTATE 22P02). */
export function isInvalidTextRepresentation(error: unknown): boolean {
  return anyWrappedError(error, signalsInvalidText);
}

function anyWrappedError(error: unknown, matches: (error: Error) => boolean): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<Error>();
  while (pending.length > 0 && seen.size < MAX_WRAPPED_ERRORS) {
    const current = pending.shift();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    if (matches(current)) return true;
    // TypeORM's QueryFailedError keeps the driver's error as `driverError`, and
    // a connection that tried several addresses, such as IPv6 and IPv4 for
    // localhost, fails with an AggregateError of the per-address errors.
    pending.push(current.cause, (current as { driverError?: unknown }).driverError);
    if (current instanceof AggregateError) pending.push(...current.errors);
  }
  return false;
}

export class Database {
  readonly provider: DatabaseProviderName = selectedDatabaseProvider();
  readonly sql: SQL;
  private readonly guard?: PoolGuard;
  private ready?: Promise<void>;

  constructor(env: AppEnv, sql?: SQL) {
    if (sql) {
      this.sql = sql;
      return;
    }
    const url = databaseUrl(env);
    if (this.provider === "sqlite") {
      const open = (): SQL => new SQL(url, { adapter: "sqlite", create: true, readwrite: true, strict: true });
      const sql = open();
      // As Bun read the URL: it gives every form of an in-memory database this name.
      this.sql = waitingSqlite(sql, (sql.options as { filename?: unknown }).filename === ":memory:" ? undefined : open);
      return;
    }
    this.guard = new PoolGuard(() => new SQL(url, postgresPoolOptions(env)), {
      stallTimeoutMs: env.DB_QUERY_TIMEOUT_MS,
      serverAnswers: () => answersOnNewConnection(url, env.READINESS_CHECK_TIMEOUT_MS),
    });
    // The supervisor's next connect() then checks the new pool.
    this.guard.onLost(() => {
      this.ready = undefined;
    });
    this.sql = this.guard.sql;
  }

  /** Takes the callback to run when the pool is replaced because PostgreSQL stopped answering. */
  onLost(listener: (reason: unknown) => void): void {
    this.guard?.onLost(listener);
  }

  connect(): Promise<void> {
    if (!this.ready) {
      const attempt = this.initialize();
      this.ready = attempt;
      // Forget a failed start so the next call retries instead of replaying the failure.
      void attempt.catch(() => {
        if (this.ready === attempt) this.ready = undefined;
      });
    }
    return this.ready;
  }

  async ping(): Promise<void> {
    await this.connect();
    await this.sql`SELECT 1`;
  }

  async close(): Promise<void> {
    await this.sql.close();
  }

  private async initialize(): Promise<void> {
    if (this.provider === "sqlite") {
      await this.sql`PRAGMA journal_mode = WAL`;
      await this.sql`PRAGMA foreign_keys = ON`;
      // SQLite would wait by sleeping on the server's only thread; see sqlite-wait.ts.
      await this.sql`PRAGMA busy_timeout = 0`;
    }
    await this.sql`SELECT 1`;
  }
}
