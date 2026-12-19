import { describe, expect, it } from "bun:test";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { PROVIDERS } from "./config/providers";

const API = join(__dirname, "..");
const PASSWORD = "entry-secret-0123";

/** A port nothing listens on: taken, then released. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("src/migrate.ts without a reachable database", () => {
  it.skipIf(PROVIDERS.database !== "postgres")("prints a short line without the address", async () => {
    const port = await closedPort();
    const child = Bun.spawn([process.execPath, "src/migrate.ts"], {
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
    const output = stdout + stderr;
    expect(code).toBe(1);
    expect(output).toContain("Run database migrations failed: the database could not be reached (ECONNREFUSED)");
    for (const detail of ["127.0.0.1", String(port), PASSWORD]) expect(output).not.toContain(detail);
  });

  const ROLE = "ledger_owner_7f3";
  const DATABASE = "ledger_db_7f3";
  const CLIENT = "10.20.30.41";

  // PostgreSQL 16's own wording for each refusal; a real server answers the
  // startup message with it, as this one does.
  it.skipIf(PROVIDERS.database !== "postgres").each([
    ["28000", `no pg_hba.conf entry for host "${CLIENT}", user "${ROLE}", database "${DATABASE}", no encryption`,
      "the database refused the login (28000)"],
    ["28P01", `password authentication failed for user "${ROLE}"`, "the database refused the login (28P01)"],
    ["3D000", `database "${DATABASE}" does not exist`, "the database to connect to does not exist (3D000)"],
  ])("prints a refused connection (%s) as a fixed sentence, without the role, the database or the client", async (state, message, line) => {
    const field = (type: string, value: string): Buffer => Buffer.concat([Buffer.from(type), Buffer.from(`${value}\0`)]);
    const fields = Buffer.concat([
      field("S", "FATAL"), field("V", "FATAL"), field("C", state), field("M", message), Buffer.from([0]),
    ]);
    const reply = Buffer.concat([Buffer.from("E"), Buffer.alloc(4), fields]);
    reply.writeInt32BE(4 + fields.length, 1);
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once("data", () => socket.end(reply));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const child = Bun.spawn([process.execPath, "src/migrate.ts"], {
        cwd: API,
        env: { ...process.env, DATABASE_URL: `postgres://${ROLE}:${PASSWORD}@127.0.0.1:${port}/${DATABASE}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const output = stdout + stderr;
      expect(code).toBe(1);
      expect(output).toContain(`Run database migrations failed: ${line}`);
      expect(output).not.toMatch(/^\s+at /m);
      for (const detail of [ROLE, DATABASE, CLIENT, "127.0.0.1", String(port), PASSWORD]) expect(output).not.toContain(detail);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
