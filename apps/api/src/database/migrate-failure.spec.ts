import { describe, expect, it } from "bun:test";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { PROVIDERS } from "../config/providers";
import { databaseUnreachableText, migrationFailureText } from "./database";

const API = join(__dirname, "../..");
const PASSWORD = "entry-secret-0123";

/** A port nothing listens on: taken, then released. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Runs a migration entry against a database that refuses the connection. */
async function migrateUnreachable(entry: string): Promise<{ code: number; output: string; port: number }> {
  const port = await closedPort();
  const child = Bun.spawn([process.execPath, entry], {
    cwd: API,
    env: { ...process.env, DATABASE_URL: `postgres://podokit:${PASSWORD}@127.0.0.1:${port}/podokit` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, output: stdout + stderr, port };
}

describe("a migration that cannot reach the database", () => {
  it.skipIf(PROVIDERS.database !== "postgres")("prints a short line without the address", async () => {
    const { code, output, port } = await migrateUnreachable("src/database/migrate.ts");
    expect(code).toBe(1);
    expect(output).toContain("Migration failed: the database could not be reached (ECONNREFUSED)");
    for (const detail of ["127.0.0.1", String(port), PASSWORD]) expect(output).not.toContain(detail);
  });

  it("keeps the message of any other error", () => {
    expect(databaseUnreachableText(Object.assign(new Error("syntax error at or near \"x\""), { code: "42601" })))
      .toBeUndefined();
    expect(databaseUnreachableText(Object.assign(new Error("terminating connection"), { code: "57P01" })))
      .toBe("the database could not be reached (57P01)");
  });

  it.each([
    ["a refused socket", Object.assign(new Error("connect EACCES 10.20.30.40:5432"), {
      code: "EACCES", syscall: "connect", address: "10.20.30.40", port: 5432,
    }), "the connection to the database failed (EACCES)"],
    ["a source address it cannot use", Object.assign(new Error("connect EADDRNOTAVAIL 10.20.30.40:5432 - Local (0.0.0.0:0)"), {
      code: "EADDRNOTAVAIL", syscall: "connect", address: "10.20.30.40", port: 5432,
    }), "the connection to the database failed (EADDRNOTAVAIL)"],
    ["a certificate for another host", Object.assign(
      new Error("Hostname/IP does not match certificate's altnames: Host: db.internal.example. is not in the cert's altnames: DNS:other.example"),
      { code: "ERR_TLS_CERT_ALTNAME_INVALID", host: "db.internal.example", reason: "Host: db.internal.example. is not in the cert's altnames" },
    ), "the connection to the database failed (ERR_TLS_CERT_ALTNAME_INVALID)"],
    ["a self-signed certificate", Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
      "the connection to the database failed (DEPTH_ZERO_SELF_SIGNED_CERT)"],
    ["a wrapped refusal", new Error("Failed to initialize database adapter", {
      cause: Object.assign(new Error("connect EPERM 10.20.30.40:5432"), { code: "EPERM", syscall: "connect", address: "10.20.30.40", port: 5432 }),
    }), "the connection to the database failed (EPERM)"],
  ])("prints a fixed sentence for %s, without the host", (_name, error, line) => {
    const text = migrationFailureText(error);
    expect(text).toBe(line);
    for (const detail of ["10.20.30.40", "5432", "db.internal.example"]) expect(text).not.toContain(detail);
  });

  /** A server error the way pg reports it (PostgreSQL 16's wording, pg 8.23). */
  const pgError = (message: string, code: string, routine: string, severity = "FATAL"): Error =>
    Object.assign(new Error(message), { name: "error", severity, code, routine, file: "auth.c", line: "323" });
  /** The same error the way Bun SQL reports it: the SQLSTATE is `errno`. */
  const bunError = (message: string, errno: string): Error =>
    Object.assign(new Error(message), { code: "ERR_POSTGRES_SERVER_ERROR", errno, severity: "FATAL" });
  const ROLE = "ledger_owner_7f3";
  const DATABASE = "ledger_db_7f3";
  const CLIENT = "10.20.30.41";

  it.each([
    ["no pg_hba.conf entry", pgError(`no pg_hba.conf entry for host "${CLIENT}", user "${ROLE}", database "${DATABASE}", no encryption`,
      "28000", "ClientAuthentication"), "the database refused the login (28000)"],
    ["a role that does not exist", pgError(`role "${ROLE}" does not exist`, "28000", "InitializeSessionUserId"),
      "the database refused the login (28000)"],
    ["a role that may not log in", pgError(`role "${ROLE}" is not permitted to log in`, "28000", "InitializeSessionUserId"),
      "the database refused the login (28000)"],
    ["a wrong password", pgError(`password authentication failed for user "${ROLE}"`, "28P01", "auth_failed"),
      "the database refused the login (28P01)"],
    ["a wrong password, from Bun SQL", bunError(`password authentication failed for user "${ROLE}"`, "28P01"),
      "the database refused the login (28P01)"],
    ["a database that does not exist", pgError(`database "${DATABASE}" does not exist`, "3D000", "InitPostgres"),
      "the database to connect to does not exist (3D000)"],
    ["too many connections for a role", pgError(`too many connections for role "${ROLE}"`, "53300", "InitializeSessionUserId"),
      "the database has no free connection (53300)"],
    ["too many connections for a database", pgError(`too many connections for database "${DATABASE}"`, "53300", "CheckMyDatabase"),
      "the database has no free connection (53300)"],
    ["no CONNECT privilege", pgError(`permission denied for database "${DATABASE}"`, "42501", "CheckMyDatabase"),
      "the database denied a permission (42501)"],
    ["a statement denied on the database", pgError(`permission denied for database ${DATABASE}`, "42501", "aclcheck_error", "ERROR"),
      "the database denied a permission (42501)"],
    ["a database not accepting connections", pgError(`database "${DATABASE}" is not currently accepting connections`, "55000",
      "CheckMyDatabase"), "the database refused the connection (55000)"],
    ["a refusal TypeORM wraps", Object.assign(new Error("Connection failed"), {
      driverError: pgError(`password authentication failed for user "${ROLE}"`, "28P01", "auth_failed"),
    }), "the database refused the login (28P01)"],
  ])("prints a fixed sentence when the server refuses the connection: %s", (_name, error, line) => {
    const text = migrationFailureText(error);
    expect(text).toBe(line);
    for (const detail of [ROLE, DATABASE, CLIENT]) expect(text).not.toContain(detail);
  });

  it("keeps a migration's own error short: its message and code", () => {
    const failure = Object.assign(new Error("relation \"todos\" already exists"), { code: "42P07", query: "CREATE TABLE todos" });
    expect(migrationFailureText(failure)).toBe("relation \"todos\" already exists (42P07)");
    // An ordinary statement error from pg, severity ERROR, keeps its message.
    expect(migrationFailureText(pgError("column \"done\" of relation \"todos\" already exists", "42701", "check_for_column_name_collision",
      "ERROR"))).toBe("column \"done\" of relation \"todos\" already exists (42701)");
    expect(migrationFailureText(new Error("no migrations table"))).toBe("no migrations table");
    expect(migrationFailureText({ password: PASSWORD })).toBe("unknown error");
  });
});
