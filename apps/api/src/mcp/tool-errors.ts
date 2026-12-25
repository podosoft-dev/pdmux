import { AppException } from "@podosoft/podokit-contracts";
import { SQL } from "bun";
import { TypeORMError } from "typeorm";

import { isUnstorableTextError } from "../common/text-cut";
import { isDatabaseUnavailable, isInvalidTextRepresentation } from "../database/database";
import { ProductLogger } from "../logging/product-logger";

const logger = new ProductLogger("McpTools");

// Bounds the walk over wrapped errors, which may form a cycle.
const MAX_WRAPPED_ERRORS = 16;

/**
 * Whether PostgreSQL answered with this error, read by the `pg` driver, which Better Auth's pool uses.
 * By its fields and not its class: two copies of the driver have two classes.
 */
function isPgServerError(error: Error): boolean {
  const { severity, code } = error as { severity?: unknown; code?: unknown };
  return typeof severity === "string" && typeof code === "string" && /^[0-9A-Z]{5}$/.test(code);
}

/** Whether an error, or one it wraps, came from the database layer (TypeORM, Bun SQL or pg). */
function isDatabaseError(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<Error>();
  while (pending.length > 0 && seen.size < MAX_WRAPPED_ERRORS) {
    const current = pending.shift();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof TypeORMError || current instanceof SQL.SQLError || isPgServerError(current)) return true;
    pending.push(current.cause, (current as { driverError?: unknown }).driverError);
  }
  return false;
}

/**
 * What a tool caller may read of a failure.
 *
 * ⚠ THE MCP SERVER PRINTS `code: message` OF WHATEVER IT CATCHES (`failure()` in
 * `@pdmux/mcp`). A REST request with `workflows/runs/d01cf6db` answers 400 through
 * `renderError`, but the same id in `workflow_run_get` answered
 * `22P02: invalid input syntax for type uuid: "d01cf6db"` — the database's own
 * words, measured on the review stack on 2026-12-12. So a tool failure follows the
 * REST envelope for the database: a value PostgreSQL could not read is the caller's
 * mistake (400 `VALIDATION_ERROR`), an unreachable database is 503, and any other
 * database error is 500 without its message, which may name tables, columns,
 * constraints or values. An AppException, and a domain error with its own code
 * (a tracker or an outbound request saying why it failed), are meant for the caller
 * and pass unchanged.
 */
export function publicToolError(error: unknown): unknown {
  if (error instanceof AppException) return error;
  if (isInvalidTextRepresentation(error)) return new AppException("VALIDATION_ERROR", "Invalid input value", 400);
  if (isUnstorableTextError(error)) return new AppException("TEXT_NOT_STORABLE", "The text has a character that cannot be stored", 400);
  if (isDatabaseUnavailable(error)) {
    return new AppException("DATABASE_UNAVAILABLE", "The database is temporarily unavailable", 503);
  }
  if (isDatabaseError(error)) {
    logger.error(`MCP tool failed in the database: ${error instanceof Error ? error.message : String(error)}`);
    return new AppException("INTERNAL_ERROR", "Internal server error", 500);
  }
  return error;
}

/**
 * The gateway the MCP server calls, with every method's failure passed through
 * publicToolError. One wrapper at the boundary, so a tool added later cannot forget it.
 */
export function withPublicToolErrors<T extends object>(gateway: T): T {
  return new Proxy(gateway, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        let result: unknown;
        try {
          result = value.apply(target, args);
        } catch (error) {
          throw publicToolError(error);
        }
        if (result instanceof Promise) {
          return result.catch((error: unknown) => {
            throw publicToolError(error);
          });
        }
        return result;
      };
    },
  });
}
