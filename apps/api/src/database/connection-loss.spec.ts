import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { Socket, Subprocess } from "bun";
import type { BetterAuthOptions } from "better-auth";
import { join } from "node:path";
import { authLog } from "../auth/auth-log";
import { databaseUnavailable } from "../auth/database-outage";
import { desktopAuthOptions } from "../desktop/auth-options";
import { connectionFailure, withoutConnectionDetails } from "./connection-loss";
import { SchemaNotCurrentError } from "./schema-readiness";

const API = join(__dirname, "..", "..");
const PASSWORD = "a-password-that-must-not-be-logged";

interface FakePostgres {
  port: number;
  /** What PostgreSQL does on `pg_ctl stop -m fast`: it says 57P01 to every connection and closes it. */
  stop(): void;
  /** What a lost network or a killed server does: the connections close without a word. */
  cut(): void;
  close(): void;
}

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "latin1");
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const READY = message("Z", Buffer.from("I"));
const SELECTED = Buffer.concat([message("C", Buffer.from("SELECT 0\0")), READY]);
// As PostgreSQL 16.10 sends it when it is stopped.
const STOPPING = message("E", Buffer.from(
  "SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0Fpostgres.c\0L3363\0RProcessInterrupts\0\0",
));

/** Speaks enough of the protocol for pg to connect and run a query without parameters. */
function fakePostgres(): FakePostgres {
  const sockets = new Set<Socket<undefined>>();
  const started = new WeakSet<Socket<undefined>>();
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) { sockets.add(socket); },
      close(socket) { sockets.delete(socket); },
      data(socket, data) {
        if (!started.has(socket)) {
          started.add(socket);
          socket.write(Buffer.concat([message("R", Buffer.from([0, 0, 0, 0])), READY]));
        } else if (data[0] === "Q".charCodeAt(0)) {
          socket.write(SELECTED);
        }
      },
    },
  });
  const end = (last?: Buffer): void => {
    for (const socket of sockets) {
      if (last) socket.write(last);
      socket.end();
    }
  };
  return {
    port: listener.port,
    stop: () => end(STOPPING),
    cut: () => { for (const socket of sockets) socket.terminate(); },
    close: () => listener.stop(true),
  };
}

const running: Array<{ close(): void }> = [];
afterEach(() => { for (const one of running.splice(0)) one.close(); });

interface Process {
  output(): string;
  says(line: string): Promise<void>;
  /** Waits for that many lines about a lost connection. */
  lost(count: number): Promise<void>;
  go(): void;
  exited: Promise<number>;
}

/** A process of its own, as the API and the worker are: an error nobody listens to must be able to end it. */
function start(command: string[], port: number): Process {
  const child: Subprocess<"pipe", "pipe", "pipe"> = Bun.spawn([process.execPath, ...command], {
    cwd: API,
    env: {
      PATH: process.env.PATH ?? "", NODE_ENV: "production", LOG_LEVEL: "warn",
      POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: String(port), POSTGRES_PASSWORD: PASSWORD,
      BETTER_AUTH_SECRET: "0".repeat(64), BETTER_AUTH_URL: "https://localhost", CORS_ORIGIN: "https://localhost",
    },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  running.push({ close: () => child.kill("SIGKILL") });
  let output = "";
  const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output += decoder.decode(chunk, { stream: true });
  };
  const drained = Promise.all([read(child.stdout), read(child.stderr)]);
  let ended = false;
  const exited = child.exited.then(async (code) => { await drained; ended = true; return code; });
  const until = async (what: string, said: () => boolean): Promise<void> => {
    const deadline = Date.now() + 20_000;
    while (!said()) {
      // The output is not printed: what it holds is what these tests are about.
      if (ended || Date.now() > deadline) throw new Error(`The process ${ended ? "ended" : "went on"} without saying ${what}`);
      await Bun.sleep(10);
    }
  };
  return {
    output: () => output,
    says: (line) => until(`"${line}"`, () => output.includes(line)),
    lost: (count) => until(`${count} times that a connection was lost`, () => output.split("Database connection lost").length > count),
    go() { child.stdin.write("go\n"); void child.stdin.flush(); },
    exited,
  };
}

// The wiring under test is the product's own: `createApp` as in main.ts, `configureWorkers` as in main-worker.ts.
const WIRING = {
  API: `
    const { createApp } = await import("./src/app");
    const { createCoreServices } = await import("./src/core/services");
    const { validateEnv } = await import("./src/config/env.validation");
    const env = validateEnv(process.env);
    createApp({ env, services: createCoreServices(env) });`,
  worker: `
    const { configureWorkers } = await import("./src/worker.extensions");
    await configureWorkers({ onClose() {} }).catch(() => undefined);`,
} as const;

function program(wiring: keyof typeof WIRING): string[] {
  // In a function and not at the top level: Bun only ends the process on an
  // uncaught error once the entry module has been evaluated, as it has in the API.
  return ["-e", `async function main() {
    ${WIRING[wiring]}
    const { postgresPool } = await import("./src/auth/db");
    const input = Bun.stdin.stream().getReader();
    const say = async (line) => { console.log(line); await input.read(); };
    await postgresPool.query("SELECT 1");
    await say("idle, to be stopped");
    // As Kysely holds a client for a query or a transaction.
    const client = await postgresPool.connect();
    await say("held, to be stopped");
    client.release();
    await postgresPool.query("SELECT 1");
    await say("idle, to be cut");
    await postgresPool.query("SELECT 1");
    console.log("answered again");
    process.exit(0);
  }
  void main();`];
}

/** The address, the password and the client object pg hangs on the error. */
function expectNoConnectionDetails(output: string, port: number): void {
  const found = [PASSWORD, "127.0.0.1", String(port), "connectionParameters", "saslSession", "_queryQueue"]
    .filter((detail) => output.includes(detail));
  expect(found).toEqual([]);
}

describe("[TC-PDHOST-073] PostgreSQL stops under a running process", () => {
  for (const wiring of ["API", "worker"] as const) {
    it(`the ${wiring} outlives the end of an idle and of a held connection, and its next query is answered`, async () => {
      const postgres = fakePostgres();
      running.push(postgres);
      const child = start(program(wiring), postgres.port);
      await child.says("idle, to be stopped");
      postgres.stop();
      await child.lost(1);
      child.go();
      await child.says("held, to be stopped");
      postgres.stop();
      await child.lost(2);
      child.go();
      await child.says("idle, to be cut");
      postgres.cut();
      await child.lost(3);
      child.go();
      expect(await child.exited).toBe(0);
      expect(child.output()).toContain("answered again");
      // [TC-PDHOST-074] One line for each connection, with the code and the sentence.
      expect(child.output().match(/Database connection lost/g)).toHaveLength(3);
      expect(child.output().match(/PostgreSQL is stopping or starting/g)).toHaveLength(2);
      expect(child.output().match(/57P01/g)).toHaveLength(2);
      // Not a second line from the auth pool's own report.
      expect(child.output()).not.toContain("closed a database connection");
      expectNoConnectionDetails(child.output(), postgres.port);
    }, 30_000);
  }
});

describe("[TC-PDHOST-074] What a log keeps of a failed database connection", () => {
  const refused = (): Error => Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5432"), {
    code: "ECONNREFUSED", syscall: "connect", address: "10.1.2.3", port: 5432,
    client: { connectionParameters: { password: PASSWORD } },
  });

  it("is the code and a fixed sentence", () => {
    const cases: Array<[unknown, string, string]> = [
      [refused(), "ECONNREFUSED", "The connection could not be opened, or it was closed"],
      [new Error("Connection terminated unexpectedly"), "UNKNOWN", "The connection could not be opened, or it was closed"],
      [Object.assign(new Error('no pg_hba.conf entry for host "10.1.2.3", user "pdmux"'), { code: "28000" }), "28000", "PostgreSQL refused the sign-in"],
      [Object.assign(new Error('database "pdmux" does not exist'), { code: "3D000" }), "3D000", "PostgreSQL has no such database"],
      [Object.assign(new Error("sorry, too many clients already"), { code: "53300" }), "53300", "PostgreSQL has no room for another connection"],
      [Object.assign(databaseUnavailable(), { cause: refused() }), "ECONNREFUSED", "The connection could not be opened, or it was closed"],
    ];
    for (const [error, code, reason] of cases) expect(connectionFailure(error)).toEqual({ code, reason });
  });

  it("leaves every other error as it is", () => {
    const duplicate = Object.assign(new Error("duplicate key value"), { code: "23505" });
    const schema = new SchemaNotCurrentError("Application database has pending migrations");
    expect(withoutConnectionDetails(duplicate)).toBe(duplicate);
    expect(withoutConnectionDetails(schema)).toBe(schema);
  });

  it("makes an error that can be printed whole", () => {
    const printed = Bun.inspect(withoutConnectionDetails(refused()));
    expect(printed).toContain("ECONNREFUSED");
    expect(printed).not.toContain("10.1.2.3");
    expect(printed).not.toContain(PASSWORD);
  });

  it("is what Better Auth writes for the errors it logs whole", () => {
    const options: BetterAuthOptions = desktopAuthOptions<BetterAuthOptions>({});
    expect(options.logger?.log).toBe(authLog);
    const write = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const other = new Error("Invalid session token");
      authLog("error", "INTERNAL_SERVER_ERROR", refused());
      authLog("error", "INTERNAL_SERVER_ERROR", other);
      // Better Auth passes some errors as the message.
      authLog("error", refused() as unknown as string);
      const reason = "The connection could not be opened, or it was closed (ECONNREFUSED)";
      expect(write.mock.calls[0]).toEqual([expect.stringMatching(/ ERROR \[Better Auth\]: INTERNAL_SERVER_ERROR$/), reason]);
      expect(write.mock.calls[1]?.[1]).toBe(other);
      expect(write.mock.calls[2]).toEqual([expect.stringContaining(`ERROR [Better Auth]: ${reason}`)]);
    } finally {
      write.mockRestore();
    }
  });

  it("is all the worker prints when PostgreSQL refuses it at the start", async () => {
    const postgres = fakePostgres();
    postgres.close();
    const child = start(["src/main-worker.ts"], postgres.port);
    expect(await child.exited).not.toBe(0);
    expect(child.output()).toContain("(ECONNREFUSED)");
    expectNoConnectionDetails(child.output(), postgres.port);
  }, 30_000);
});
