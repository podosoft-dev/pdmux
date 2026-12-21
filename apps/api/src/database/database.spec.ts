import { SQL } from "bun";
import { describe, expect, it } from "bun:test";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { QueryFailedError } from "typeorm";
import { validateEnv } from "../config/env.validation";
import { PROVIDERS } from "../config/providers";
import {
  Database,
  databaseUrl,
  isDatabaseUnavailable,
  isInvalidTextRepresentation,
  postgresPoolOptions,
  sqliteDatabasePath,
} from "./database";
import type { DatabaseProviderName } from "@podosoft/podokit-runtime";

const env = validateEnv({
  NODE_ENV: "test",
  PORT: 5002,
  POSTGRES_HOST: "localhost",
  POSTGRES_PORT: 5432,
  POSTGRES_USER: "podokit",
  POSTGRES_PASSWORD: "podokit",
  POSTGRES_DB: "podokit",
});

function databaseProvider(): DatabaseProviderName {
  return PROVIDERS.database;
}

interface ProbedSql {
  sql: SQL;
  probes: () => number;
  setAvailable: (available: boolean) => void;
  close: () => Promise<void>;
}

// Counts `SELECT 1` probes against an in-memory database and can simulate an outage.
function probedSql(): ProbedSql {
  const target = new SQL(":memory:", { adapter: "sqlite" });
  let probes = 0;
  let available = true;
  const sql = new Proxy(target, {
    apply(query, thisArg: unknown, args: unknown[]): unknown {
      const [strings] = args;
      if (Array.isArray(strings) && strings.join("").trim() === "SELECT 1") {
        probes += 1;
        if (!available) return Promise.reject(new Error("database unavailable"));
      }
      return Reflect.apply(query, thisArg, args);
    },
  });
  return {
    sql,
    probes: () => probes,
    setAvailable: (value) => {
      available = value;
    },
    close: () => target.close(),
  };
}

interface LocalDns {
  resolver: Resolver;
  close: () => void;
}

// A resolver that asks a DNS server on a local UDP port instead of the system's,
// whose answers depend on the machine. The server answers every query with
// NXDOMAIN, or never answers when `answers` is false.
async function localDns(answers: boolean): Promise<LocalDns> {
  const server = createSocket("udp4");
  if (answers) {
    server.on("message", (query, peer) => {
      // The header and the question, flagged as a response with RCODE 3 and no records.
      let end = 12;
      while (end < query.length && query[end] !== 0) end += (query[end] ?? 0) + 1;
      const response = Buffer.from(query.subarray(0, end + 5));
      response[2] = 0x80 | ((query[2] ?? 0) & 0x01);
      response[3] = 0x83;
      response.writeUInt16BE(1, 4);
      response.fill(0, 6, 12);
      server.send(response, peer.port, peer.address);
    });
  }
  await new Promise<void>((resolve) => server.bind(0, "127.0.0.1", resolve));
  // Bun waits at least a second for an answer; a single try keeps that the whole wait.
  const resolver = new Resolver({ timeout: 200, tries: 1 });
  resolver.setServers([`127.0.0.1:${server.address().port}`]);
  return { resolver, close: () => server.close() };
}

async function lookupError(answers: boolean): Promise<unknown> {
  const dns = await localDns(answers);
  try {
    return await dns.resolver.resolve4("database.invalid").then(() => undefined, (reason: unknown) => reason);
  } finally {
    dns.close();
  }
}

describe("database provider", () => {
  it("uses DATABASE_URL as the canonical connection setting", () => {
    const provider = databaseProvider();
    const DATABASE_URL = provider === "sqlite"
      ? "sqlite://:memory:"
      : "postgres://podokit:podokit@localhost:5432/podokit";
    expect(databaseUrl({ ...env, DATABASE_URL })).toBe(DATABASE_URL);
  });

  it("keeps the PostgreSQL fields as a fallback and creates a SQLite default", () => {
    const url = databaseUrl(env);
    const provider = databaseProvider();
    if (provider === "sqlite") expect(url).toMatch(/^sqlite:\/\//);
    else expect(url).toBe("postgres://podokit:podokit@localhost:5432/podokit");
  });

  it("rejects a connection URL for the other database dialect", () => {
    const provider = databaseProvider();
    const DATABASE_URL = provider === "sqlite"
      ? "postgres://podokit:podokit@localhost:5432/podokit"
      : "sqlite://:memory:";
    expect(() => databaseUrl({ ...env, DATABASE_URL })).toThrow("DATABASE_URL must use");
  });

  it("puts the default SQLite database at SQLITE_PATH", () => {
    const root = mkdtempSync(join(tmpdir(), "podokit-sqlite-"));
    try {
      const path = join(root, "state", "app.sqlite");
      expect(databaseUrl({ ...env, SQLITE_PATH: path }, "sqlite")).toBe(`sqlite://${path}`);
      expect(existsSync(dirname(path))).toBe(true);
      expect(databaseUrl(env, "sqlite")).toBe(`sqlite://${join(process.cwd(), "data/podokit.sqlite")}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the file that Bun opens for the same URL", async () => {
    const folder = process.cwd();
    const root = mkdtempSync(join(tmpdir(), "podokit-sqlite-"));
    const paths = [
      "app.sqlite", "./app.sqlite", "data/app.sqlite", "Data:1/app.sqlite", `../${basename(root)}/app.sqlite`,
      `${root}/app.sqlite`, "an%20app.sqlite", `${root}/an%20app.sqlite`, "100%.sqlite", `${root}/100%.sqlite`,
    ];
    const urls = [
      ":memory:", "sqlite:memory",
      ...["sqlite://", "sqlite:", "file://", "file:"].flatMap((scheme) =>
        [":memory:", ...paths, ...paths.map((path) => `${path}?mode=rwc`)].map((path) => `${scheme}${path}`)),
      "sqlite:", "file:",
    ];
    try {
      // Bun creates the file that a URL names.
      process.chdir(root);
      for (const url of urls) {
        const path = sqliteDatabasePath(url);
        const sql = new SQL(url, { adapter: "sqlite" });
        expect([url, path]).toEqual([url, (sql.options as { filename?: string }).filename ?? ""]);
        await sql.close();
      }
    } finally {
      process.chdir(folder);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("creates the parent directory for an explicit SQLite database", () => {
    const root = mkdtempSync(join(tmpdir(), "podokit-sqlite-"));
    try {
      const path = join(root, "nested", "app.sqlite");
      expect(sqliteDatabasePath(`sqlite://${path}`)).toBe(path);
      expect(existsSync(dirname(path))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Database ping", () => {
  it("queries the database on every ping", async () => {
    const probe = probedSql();
    const database = new Database(env, probe.sql);
    try {
      await database.ping();
      const afterFirstPing = probe.probes();
      await database.ping();
      await database.ping();
      expect(probe.probes()).toBe(afterFirstPing + 2);
    } finally {
      await probe.close();
    }
  });

  it("reports an outage that starts after a successful connect", async () => {
    const probe = probedSql();
    const database = new Database(env, probe.sql);
    try {
      await database.connect();
      probe.setAvailable(false);
      await expect(database.ping()).rejects.toThrow("database unavailable");
      probe.setAvailable(true);
      await expect(database.ping()).resolves.toBeUndefined();
    } finally {
      await probe.close();
    }
  });

  it("retries the connection after a failed attempt", async () => {
    const probe = probedSql();
    const database = new Database(env, probe.sql);
    try {
      probe.setAvailable(false);
      await expect(database.connect()).rejects.toThrow("database unavailable");
      probe.setAvailable(true);
      await expect(database.ping()).resolves.toBeUndefined();
      await expect(database.connect()).resolves.toBeUndefined();
    } finally {
      await probe.close();
    }
  });
});

describe("Database on SQLite", () => {
  // PROVIDERS is read when the module loads, so this runs in a process of its own,
  // on a new file, whichever database the application selected.
  async function inNewProcess(
    script: string,
    databaseUrlOf: (file: string) => string,
    cwdOf: (root: string) => string = () => join(__dirname, "../.."),
  ): Promise<[string, string]> {
    const root = mkdtempSync(join(tmpdir(), "database-sqlite-"));
    const file = join(root, "app.sqlite");
    mkdirSync(join(root, "nested"));
    const setup = `
      const file = ${JSON.stringify(file)};
      const { Database: Sqlite } = await import("bun:sqlite");
      const { validateEnv } = await import(${JSON.stringify(join(__dirname, "../config/env.validation.ts"))});
      const { Database } = await import(${JSON.stringify(join(__dirname, "database.ts"))});
      const database = new Database(validateEnv(process.env));
      await database.connect();
      await database.sql\`CREATE TABLE note (text TEXT NOT NULL)\`;`;
    try {
      const child = Bun.spawn([process.execPath, "--eval", `${setup}\n${script}\nprocess.exit(0);`], {
        cwd: cwdOf(root),
        env: { ...process.env, DATABASE_PROVIDER: "sqlite", DATABASE_URL: databaseUrlOf(file) },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return [stdout.trim(), stderr];
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("waits for another connection's transaction without stopping the server", async () => {
    const script = `
      const other = new Sqlite(file);
      other.run("BEGIN IMMEDIATE");
      other.run("INSERT INTO note VALUES ('held')");
      setTimeout(() => other.run("COMMIT"), 50);
      await database.sql\`INSERT INTO note VALUES ('written')\`;
      const [{ timeout }] = await database.sql\`PRAGMA busy_timeout\`;
      const rows = await database.sql\`SELECT text FROM note\`;
      console.log(JSON.stringify([timeout, rows.map((row) => row.text)]));`;
    expect(await inNewProcess(script, (file) => `sqlite://${file}`))
      .toEqual([JSON.stringify([0, ["held", "written"]]), ""]);
  });

  // Prints what a read made during a transaction sees, whether the transaction
  // enforces foreign keys, and what is stored once it has been rolled back.
  const beside = `
    let seen, enforced;
    const transaction = database.sql.begin(async (tx) => {
      await tx\`INSERT INTO note VALUES ('inside')\`;
      [[enforced]] = await tx\`PRAGMA foreign_keys\`.values();
      await Bun.sleep(50);
      seen ??= "nothing yet";
      throw new Error("rolled back");
    }).catch(() => undefined);
    await Bun.sleep(5);
    const read = database.sql\`SELECT text FROM note\`.then((rows) => { seen ??= rows.length; });
    await database.sql\`INSERT INTO note VALUES ('beside')\`;
    await Promise.all([transaction, read]);
    const rows = await database.sql\`SELECT text FROM note\`;
    console.log(JSON.stringify([seen, enforced, rows.map((row) => row.text)]));`;

  it("keeps a statement out of a transaction that is open meanwhile, and reads without waiting for it", async () => {
    expect(await inNewProcess(beside, (file) => `sqlite://${file}`)).toEqual([JSON.stringify([0, 1, ["beside"]]), ""]);
  });

  it.each([":memory:", "sqlite::memory:", "sqlite://:memory:", "file::memory:", "file::memory:?cache=shared", "sqlite:"])(
    "keeps a statement out of a transaction in the in-memory database %s, where a read waits too",
    async (url) => {
      expect(await inNewProcess(beside, () => url))
        .toEqual([JSON.stringify(["nothing yet", 1, ["beside"]]), ""]);
    },
  );

  it.each(["sqlite:nested/app.db", "sqlite://nested/app.db", "file:nested/app.db", "file:./nested/app.db"])(
    "opens %s below the current folder, for its transactions too",
    async (url) => {
      const script = `
        const { existsSync } = await import("node:fs");
        await database.sql.begin(async (tx) => { await tx\`INSERT INTO note VALUES ('stored')\`; });
        const rows = new Sqlite("nested/app.db").query("SELECT text FROM note").all();
        console.log(JSON.stringify([rows, existsSync("/nested")]));`;
      expect(await inNewProcess(script, () => url, (root) => root))
        .toEqual([JSON.stringify([[{ text: "stored" }], false]), ""]);
    },
  );
});

describe("PostgreSQL pool settings", () => {
  it("bounds connections and converts the millisecond settings to Bun seconds", () => {
    expect(postgresPoolOptions(env)).toEqual({ max: 20, connectionTimeout: 10, idleTimeout: 30 });
    expect(env.DB_AUTH_POOL_MAX).toBe(10);
    expect(
      postgresPoolOptions(validateEnv({ DB_POOL_MAX: "5", DB_CONNECT_TIMEOUT_MS: "2500", DB_IDLE_TIMEOUT_MS: "0" })),
    ).toEqual({ max: 5, connectionTimeout: 2.5, idleTimeout: 0 });
  });

  it("rejects pool settings that would disable the limits", () => {
    expect(() => validateEnv({ DB_POOL_MAX: "0" })).toThrow("DB_POOL_MAX");
    expect(() => validateEnv({ DB_AUTH_POOL_MAX: "-1" })).toThrow("DB_AUTH_POOL_MAX");
    expect(() => validateEnv({ DB_CONNECT_TIMEOUT_MS: "0" })).toThrow("DB_CONNECT_TIMEOUT_MS");
    expect(() => validateEnv({ DB_QUERY_TIMEOUT_MS: "0" })).toThrow("DB_QUERY_TIMEOUT_MS");
  });

  it("bounds a query on a server that stopped answering after ten seconds by default", () => {
    expect(env.DB_QUERY_TIMEOUT_MS).toBe(10_000);
    expect(validateEnv({ DB_QUERY_TIMEOUT_MS: "2500" }).DB_QUERY_TIMEOUT_MS).toBe(2_500);
  });
});

describe("isDatabaseUnavailable", () => {
  it("recognizes Bun SQL connection failures", () => {
    for (const code of [
      "ERR_POSTGRES_CONNECTION_TIMEOUT",
      "ERR_POSTGRES_CONNECTION_REFUSED",
      "ERR_POSTGRES_CONNECTION_FAILED",
      "ERR_POSTGRES_CONNECTION_CLOSED",
    ]) {
      expect(isDatabaseUnavailable(new SQL.PostgresError("Connection failed", { code }))).toBe(true);
    }
  });

  it("recognizes pg pool, connection, and query timeouts, also when wrapped", () => {
    const acquire = new Error("timeout exceeded when trying to connect");
    const connect = new Error("Connection terminated due to connection timeout");
    expect(isDatabaseUnavailable(acquire)).toBe(true);
    expect(isDatabaseUnavailable(connect)).toBe(true);
    expect(isDatabaseUnavailable(new Error("Query read timeout"))).toBe(true);
    expect(isDatabaseUnavailable(new Error("Failed to get session", { cause: acquire }))).toBe(true);
  });

  it("recognizes refused, dropped, and shut-down connections from pg and Bun SQL", () => {
    const socket = (code: string): Error => Object.assign(new Error(`connect ${code}`), { code });
    const server = (code: string): Error => Object.assign(new Error("server error"), { code });
    for (const code of ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"]) {
      expect(isDatabaseUnavailable(socket(code))).toBe(true);
    }
    expect(isDatabaseUnavailable(new Error("Connection terminated unexpectedly"))).toBe(true);
    for (const code of ["57P01", "57P02", "57P03", "08006", "08P01"]) {
      expect(isDatabaseUnavailable(server(code))).toBe(true);
      expect(
        isDatabaseUnavailable(new SQL.PostgresError("server error", { code: "ERR_POSTGRES_SERVER_ERROR", errno: code })),
      ).toBe(true);
    }
    expect(isDatabaseUnavailable(new Error("Failed to save", { cause: socket("ECONNREFUSED") }))).toBe(true);
  });

  it("recognizes host lookup failures from Bun and Node", () => {
    // Bun reports an unknown host as ENOTFOUND and a lookup timeout as ETIMEOUT;
    // Node reports a lookup it could not complete as EAI_AGAIN.
    for (const code of ["ENOTFOUND", "ETIMEOUT", "EAI_AGAIN"]) {
      expect(isDatabaseUnavailable(Object.assign(new Error(`getaddrinfo ${code} db`), { code }))).toBe(true);
    }
  });

  it("recognizes a pg client that was ended or broke while a query waited", () => {
    for (const message of [
      "Connection terminated",
      "Client was closed and is not queryable",
      "Client has encountered a connection error and is not queryable",
    ]) {
      expect(isDatabaseUnavailable(new Error(message))).toBe(true);
    }
  });

  it("follows the per-address errors of a connection that tried several addresses", () => {
    const refused = (address: string): Error =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}:5432`), { code: "ECONNREFUSED" });
    expect(isDatabaseUnavailable(new AggregateError([refused("::1"), refused("127.0.0.1")]))).toBe(true);
    expect(isDatabaseUnavailable(new AggregateError([new Error("first"), new Error("second")]))).toBe(false);
  });

  it("follows the driver error that TypeORM wraps", () => {
    const failed = (driverError: Error): QueryFailedError => new QueryFailedError("SELECT 1", [], driverError);
    expect(isDatabaseUnavailable(failed(new Error("Connection terminated")))).toBe(true);
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
    expect(isDatabaseUnavailable(failed(new AggregateError([refused])))).toBe(true);
    expect(isDatabaseUnavailable(failed(Object.assign(new Error("duplicate key"), { code: "23505" })))).toBe(false);
  });

  it("stops at an error that wraps itself", () => {
    const loop = new Error("outer");
    loop.cause = new Error("inner", { cause: loop });
    expect(isDatabaseUnavailable(loop)).toBe(false);
  });

  it("leaves query and application errors alone", () => {
    expect(isDatabaseUnavailable(new SQL.PostgresError("syntax error", { code: "ERR_POSTGRES_SYNTAX_ERROR" })))
      .toBe(false);
    expect(
      isDatabaseUnavailable(new SQL.PostgresError("duplicate key", { code: "ERR_POSTGRES_SERVER_ERROR", errno: "23505" })),
    ).toBe(false);
    expect(isDatabaseUnavailable(new Error("timeout"))).toBe(false);
    expect(isDatabaseUnavailable(Object.assign(new Error("duplicate key"), { code: "23505" }))).toBe(false);
    expect(isDatabaseUnavailable(Object.assign(new Error("not found"), { code: "ENOENT" }))).toBe(false);
    expect(isDatabaseUnavailable("ERR_POSTGRES_CONNECTION_TIMEOUT")).toBe(false);
    expect(isDatabaseUnavailable(undefined)).toBe(false);
  });

  it("recognizes a real lookup of a host that does not exist", async () => {
    const error = await lookupError(true);
    expect((error as { code?: unknown }).code).toBe("ENOTFOUND");
    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it("recognizes a real lookup that the resolver never answers", async () => {
    const error = await lookupError(false);
    expect((error as { code?: unknown }).code).toBe("ETIMEOUT");
    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it("recognizes a real refused connection to localhost", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // localhost may resolve to ::1 and 127.0.0.1; a client that tries both fails
    // with an AggregateError of the two refusals.
    const error = await new Promise<unknown>((resolve) => {
      const socket = connect({ host: "localhost", port });
      socket.once("connect", () => {
        socket.destroy();
        resolve(undefined);
      });
      socket.once("error", resolve);
    });
    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it("recognizes a real Bun SQL connection timeout", async () => {
    // Accepts the TCP connection and never answers, like an overloaded server.
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const sql = new SQL(`postgres://podokit:podokit@127.0.0.1:${server.port}/podokit`, { connectionTimeout: 0.2 });
    try {
      const error: unknown = await sql`SELECT 1`.then(() => undefined, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(SQL.PostgresError);
      expect(isDatabaseUnavailable(error)).toBe(true);
    } finally {
      await sql.close();
      server.stop(true);
    }
  });
});

describe("isInvalidTextRepresentation", () => {
  // Shapes measured against PostgreSQL 16 with `SELECT 'x'::uuid`.
  const bunError = (errno: string): Error =>
    new SQL.PostgresError('invalid input syntax for type uuid: "x"', { code: "ERR_POSTGRES_SERVER_ERROR", errno });
  const pgError = (code: string): Error =>
    Object.assign(new Error('invalid input syntax for type uuid: "x"'), { code, severity: "ERROR" });

  it("recognizes SQLSTATE 22P02 from Bun SQL, pg, and TypeORM", () => {
    expect(isInvalidTextRepresentation(bunError("22P02"))).toBe(true);
    expect(isInvalidTextRepresentation(pgError("22P02"))).toBe(true);
    expect(isInvalidTextRepresentation(new QueryFailedError("SELECT $1::uuid", ["x"], pgError("22P02")))).toBe(true);
    expect(isInvalidTextRepresentation(new Error("wrapped", { cause: bunError("22P02") }))).toBe(true);
  });

  it("reads the SQLSTATE, not the message", () => {
    expect(isInvalidTextRepresentation(bunError("23505"))).toBe(false);
    expect(isInvalidTextRepresentation(pgError("23505"))).toBe(false);
    expect(isInvalidTextRepresentation(new Error('invalid input syntax for type uuid: "x"'))).toBe(false);
    expect(isInvalidTextRepresentation("22P02")).toBe(false);
  });

  it("is not a database outage", () => {
    expect(isDatabaseUnavailable(bunError("22P02"))).toBe(false);
  });
});
