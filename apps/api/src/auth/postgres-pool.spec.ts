import { describe, expect, it } from "bun:test";
import type { Socket } from "bun";
import type { PoolClient } from "pg";
import { AuthPostgresPool, connectionLoss, type ConnectionLoss, type ConnectionLossReport } from "./postgres-pool";

interface FakePostgres {
  port: number;
  /** While false, the server keeps every connection open and ignores queries, like a paused one. */
  answering: boolean;
  accepted: number;
  closed: number;
  /** Ends every open connection the way PostgreSQL does when it stops (57P01). */
  terminate: () => void;
  stop: () => void;
}

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "latin1");
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const AUTHENTICATION_OK = message("R", Buffer.from([0, 0, 0, 0]));
const READY_FOR_QUERY = message("Z", Buffer.from("I"));
const SELECT_DONE = Buffer.concat([message("C", Buffer.from("SELECT 0\0")), READY_FOR_QUERY]);
const ADMIN_SHUTDOWN = message(
  "E",
  Buffer.from("SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0"),
);
const PASSWORD = "pool-secret-0123";

/** Speaks enough of the PostgreSQL protocol for pg to connect and run simple queries. */
function fakePostgres(): FakePostgres {
  const started = new WeakSet<Socket<undefined>>();
  const open = new Set<Socket<undefined>>();
  const server: FakePostgres = {
    port: 0,
    answering: true,
    accepted: 0,
    closed: 0,
    terminate: () => {
      for (const socket of open) {
        socket.write(ADMIN_SHUTDOWN);
        socket.end();
      }
    },
    stop: () => undefined,
  };
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        open.add(socket);
        server.accepted += 1;
      },
      close(socket) {
        open.delete(socket);
        server.closed += 1;
      },
      data(socket, data) {
        if (!started.has(socket)) {
          started.add(socket);
          socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
          return;
        }
        if (server.answering && data[0] === "Q".charCodeAt(0)) socket.write(SELECT_DONE);
      },
    },
  });
  server.port = listener.port;
  server.stop = () => listener.stop(true);
  return server;
}

function poolFor(server: FakePostgres, report?: ConnectionLossReport): AuthPostgresPool {
  return new AuthPostgresPool({
    host: "127.0.0.1",
    port: server.port,
    user: "podokit",
    password: PASSWORD,
    database: "podokit",
    max: 1,
    query_timeout: 50,
  }, report);
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("AuthPostgresPool", () => {
  it("keeps a client whose queries were answered", async () => {
    const server = fakePostgres();
    const pool = poolFor(server);
    try {
      for (let round = 0; round < 2; round += 1) {
        const client = await pool.connect();
        await client.query("SELECT 1");
        client.release();
      }
      expect(server.accepted).toBe(1);
      expect(pool.idleCount).toBe(1);
    } finally {
      await pool.end();
      server.stop();
    }
  });

  it("discards a client released while its query still waits for the reply", async () => {
    const server = fakePostgres();
    const pool = poolFor(server);
    try {
      const client = await pool.connect();
      server.answering = false;
      await expect(client.query("SELECT 1")).rejects.toThrow("Query read timeout");
      client.release();

      expect(pool.totalCount).toBe(0);
      await until(() => server.closed === 1);

      server.answering = true;
      const next = await pool.connect();
      await next.query("SELECT 1");
      next.release();
      expect(server.accepted).toBe(2);
      expect(pool.idleCount).toBe(1);
    } finally {
      await pool.end();
      server.stop();
    }
  });

  it("discards the client through the callback form and Pool.query", async () => {
    const server = fakePostgres();
    const pool = poolFor(server);
    try {
      server.answering = false;
      await expect(pool.query("SELECT 1")).rejects.toThrow("Query read timeout");
      expect(pool.totalCount).toBe(0);

      const client = await new Promise<PoolClient>((resolve, reject) => {
        pool.connect((error, connected) => (connected ? resolve(connected) : reject(error)));
      });
      await expect(client.query("SELECT 1")).rejects.toThrow("Query read timeout");
      client.release();
      expect(pool.totalCount).toBe(0);
      await until(() => server.closed === 2);
    } finally {
      await pool.end();
      server.stop();
    }
  });
});

describe("AuthPostgresPool when PostgreSQL ends a connection", () => {
  const LINE = "[auth] PostgreSQL closed a database connection (57P01); the next query opens a new one";

  function expectNoDetails(lines: string[], server: FakePostgres): void {
    const text = lines.join("\n");
    for (const detail of [PASSWORD, "127.0.0.1", String(server.port), "podokit"]) expect(text).not.toContain(detail);
  }

  it("keeps running and logs one line for an idle connection", async () => {
    const server = fakePostgres();
    const lines: string[] = [];
    const pool = poolFor(server, (line) => lines.push(line));
    try {
      await pool.query("SELECT 1");
      expect(pool.idleCount).toBe(1);
      server.terminate();
      await until(() => pool.totalCount === 0 && server.closed === 1);
      expect(lines).toEqual([LINE]);
      expectNoDetails(lines, server);
      await pool.query("SELECT 1");
      expect(server.accepted).toBe(2);
    } finally {
      await pool.end();
      server.stop();
    }
  });

  it("keeps running and logs one line for a held connection", async () => {
    const server = fakePostgres();
    const lines: string[] = [];
    const pool = poolFor(server, (line) => lines.push(line));
    try {
      const client = await pool.connect();
      server.terminate();
      await until(() => lines.length > 0 && server.closed === 1);
      client.release();
      expect(pool.totalCount).toBe(0);
      expect(lines).toEqual([LINE]);
      expectNoDetails(lines, server);
      await pool.query("SELECT 1");
      expect(server.accepted).toBe(2);
    } finally {
      await pool.end();
      server.stop();
    }
  });

  it("reports a lost connection to the function an app set after building the pool", async () => {
    const server = fakePostgres();
    const first: string[] = [];
    const second: string[] = [];
    const losses: ConnectionLoss[] = [];
    const pool = poolFor(server, (line) => first.push(line));
    pool.setConnectionLossReport((line, loss) => {
      second.push(line);
      losses.push(loss);
    });
    try {
      await pool.query("SELECT 1");
      server.terminate();
      await until(() => pool.totalCount === 0 && server.closed === 1);
      expect(first).toEqual([]);
      expect(second).toEqual([LINE]);
      expect(losses).toEqual([
        { code: "57P01", reason: "PostgreSQL is stopping, or an administrator ended the connection" },
      ]);
      expectNoDetails(losses.map((loss) => JSON.stringify(loss)), server);
    } finally {
      await pool.end();
      server.stop();
    }
  });

  it("gives a reason of its own for every code, and never the driver's text", () => {
    const message = "connect to 10.0.0.1 failed";
    expect(connectionLoss(Object.assign(new Error(message), { code: "53300" }))).toEqual({
      code: "53300",
      reason: "PostgreSQL ended the connection",
    });
    const closed = "the connection closed without a reason from PostgreSQL";
    expect(connectionLoss(Object.assign(new Error(message), { code: "ECONNRESET" }))).toEqual({ code: "ECONNRESET", reason: closed });
    for (const error of [new Error(message), { code: message }, null, "57P01"]) {
      expect(connectionLoss(error)).toEqual({ code: undefined, reason: closed });
    }
  });
});
