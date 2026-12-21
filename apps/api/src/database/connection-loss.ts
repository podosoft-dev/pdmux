import type { PoolClient } from "pg";
import type { AuthPostgresPool } from "../auth/postgres-pool";
import { isDatabaseUnavailable } from "./database";
import { SchemaNotCurrentError } from "./schema-readiness";

/** What a log keeps of a failed database connection. */
export interface ConnectionFailure {
  /** The SQLSTATE or socket error code, or `UNKNOWN`. */
  code: string;
  /** A fixed sentence, never the driver's own message: that one can name the server's address. */
  reason: string;
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,47}$/;
// Classes of SQLSTATE that refuse or end a connection: 08 connection, 28 sign-in,
// 3D database name, 53 resources, 57 operator intervention.
const CONNECTION_SQLSTATE = /^(?:08|28|3D|53|57P)/;

// Bounds the walk to the driver's own error: wrapped errors may form a cycle.
const MAX_WRAPPED_ERRORS = 16;

/** The driver's error inside TypeORM's QueryFailedError (`driverError`) or the API's 503 (`cause`). */
function innermost(error: unknown): unknown {
  let current = error;
  for (let depth = 0; depth < MAX_WRAPPED_ERRORS; depth += 1) {
    const { driverError, cause } = (current ?? {}) as { driverError?: unknown; cause?: unknown };
    const inner = driverError ?? cause;
    if (!(inner instanceof Error)) break;
    current = inner;
  }
  return current;
}

function codeOf(error: unknown): string {
  // Bun SQL keeps the SQLSTATE in `errno` and its own name in `code`; pg has the SQLSTATE in `code`.
  const { errno, code } = (innermost(error) ?? {}) as { errno?: unknown; code?: unknown };
  if (typeof errno === "string" && SQLSTATE.test(errno)) return errno;
  if (typeof code === "string" && (SQLSTATE.test(code) || ERROR_CODE.test(code))) return code;
  return "UNKNOWN";
}

function reasonFor(code: string): string {
  if (code.startsWith("57P")) return "PostgreSQL is stopping or starting";
  if (code.startsWith("28")) return "PostgreSQL refused the sign-in";
  if (code.startsWith("3D")) return "PostgreSQL has no such database";
  if (code.startsWith("53")) return "PostgreSQL has no room for another connection";
  // Socket codes carry no product: the same code means a mail server in Better Auth's log.
  return "The connection could not be opened, or it was closed";
}

function describe(error: unknown): ConnectionFailure {
  const code = codeOf(error);
  return { code, reason: reasonFor(code) };
}

/** The code and a short sentence when `error` says that the database connection failed, otherwise undefined. */
export function connectionFailure(error: unknown): ConnectionFailure | undefined {
  if (error instanceof SchemaNotCurrentError) return undefined;
  const failure = describe(error);
  const refused = SQLSTATE.test(failure.code) && CONNECTION_SQLSTATE.test(failure.code);
  return refused || isDatabaseUnavailable(error) ? failure : undefined;
}

/** A connection failure as one line of text. */
export function connectionFailureText({ code, reason }: ConnectionFailure): string {
  return `${reason} (${code})`;
}

/**
 * `error` in a form that may be printed whole. A driver's connection error names
 * the server's address and can hold the client with its password, and Bun prints
 * every property of an error nobody caught. Such an error becomes a new one with
 * the code and a short sentence; every other error is returned as it is.
 */
export function withoutConnectionDetails(error: unknown): unknown {
  const failure = connectionFailure(error);
  return failure ? Object.assign(new Error(connectionFailureText(failure)), { code: failure.code }) : error;
}

const reporters = new WeakMap<AuthPostgresPool, (failure: ConnectionFailure) => void>();

/**
 * Keeps the process running when PostgreSQL closes a connection of `pool`, and
 * reports each lost connection once.
 *
 * pg tells about a connection that ended with an `error` event: on the pool
 * while the connection is idle, and on the client while somebody holds it, as
 * Kysely does for the length of a query or transaction. An `error` event without
 * a listener ends the process. The pool has already dropped an idle client by
 * then, and drops a held one when it is released, so there is nothing to do but
 * say so: the next query opens a new connection. Calling this again for the
 * same pool replaces `report`.
 *
 * PodoKit's auth pool listens to the same events and logs a line of its own. The
 * line the operations guide names is this one, with the reason and through the
 * app's logger, so the pool's own is turned off: one line per lost connection,
 * not two.
 */
export function surviveConnectionLoss(pool: AuthPostgresPool, report: (failure: ConnectionFailure) => void): void {
  const watched = reporters.has(pool);
  reporters.set(pool, report);
  if (watched) return;
  pool.setConnectionLossReport(() => undefined);
  const known = new WeakSet<PoolClient>();
  const lost = new WeakSet<PoolClient>();
  const onLoss = (error: Error, client: PoolClient): void => {
    // A held client reports the server's reason first and then the closed socket.
    if (lost.has(client)) return;
    lost.add(client);
    reporters.get(pool)?.(describe(error));
  };
  pool.on("error", onLoss);
  // `acquire` and not `connect`, so a client that connected before this call is covered from its next use.
  pool.on("acquire", (client) => {
    if (known.has(client)) return;
    known.add(client);
    client.on("error", (error: Error) => onLoss(error, client));
  });
}
