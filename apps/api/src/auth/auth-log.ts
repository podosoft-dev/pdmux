import type { BetterAuthOptions } from "better-auth";
import { connectionFailure, connectionFailureText } from "../database/connection-loss";

type AuthLog = NonNullable<NonNullable<BetterAuthOptions["logger"]>["log"]>;

function forLog(value: unknown): unknown {
  const failure = connectionFailure(value);
  return failure ? connectionFailureText(failure) : value;
}

/**
 * Better Auth's own log format, for its `logger.log` option. Better Auth logs the
 * errors it answers 500 for whole, and the error of a database connection holds
 * the address of the server, so of that one only the code and a short sentence
 * are written. Every other error is written as before.
 */
export const authLog: AuthLog = (level, message, ...details) => {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} [Better Auth]: ${String(forLog(message))}`;
  const write = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  write(line, ...details.map(forLog));
};
