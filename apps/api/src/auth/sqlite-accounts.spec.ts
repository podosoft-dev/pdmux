import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { hashPassword } from "better-auth/crypto";
import { getMigrations } from "better-auth/db/migration";
import { desktopAuthOptions } from "../desktop/auth-options";
import { sqliteAuthDatabase } from "./sqlite-auth-database";

const PASSWORD = "a-long-enough-passw0rd";
const API = join(__dirname, "..", "..");
const cleanups: Array<() => unknown> = [];

afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "pdmux-sqlite-auth-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function connect(file: string): Database {
  const database = new Database(file, { create: true, strict: true });
  cleanups.push(() => database.close());
  return database;
}

/** What the application does to the file while the sign-in library works: it writes, and does not wait for a lock. */
interface Other { write(): void; writes: number; connection: Database }

function other(file: string): Other {
  const connection = connect(file);
  connection.run("PRAGMA journal_mode = WAL");
  connection.run("PRAGMA busy_timeout = 0");
  connection.run("CREATE TABLE IF NOT EXISTS written (n INTEGER)");
  const self: Other = { connection, writes: 0, write: () => { connection.run("INSERT INTO written VALUES (1)"); self.writes++; } };
  return self;
}

interface During { hashing?: () => void; userStored?: () => void }

/** As auth.ts builds it, with the database option of db.ts; `plain` is the handle itself, as it was before. */
function options(database: Database, { hashing, userStored }: During = {}, plain = false): BetterAuthOptions {
  const given: BetterAuthOptions = {
    database: plain ? database : sqliteAuthDatabase(database),
    secret: "sqlite-auth-database-test-secret-32-characters",
    baseURL: "http://127.0.0.1:5002",
    emailAndPassword: {
      enabled: true,
      password: { hash: async (password) => { const hash = await hashPassword(password); hashing?.(); return hash; } },
    },
    databaseHooks: { session: { create: { before: async () => { userStored?.(); } } } },
    logger: { disabled: true },
  };
  return desktopAuthOptions(given);
}

const signUp = (auth: ReturnType<typeof betterAuth>, email: string): Promise<{ user: { id: string } }> =>
  auth.api.signUpEmail({ body: { email, password: PASSWORD, name: "A" } });
const signIn = (auth: ReturnType<typeof betterAuth>, email: string): Promise<{ user: { id: string } }> =>
  auth.api.signInEmail({ body: { email, password: PASSWORD } });

async function migrated(file: string): Promise<Database> {
  const database = connect(file);
  await (await getMigrations(options(database))).runMigrations();
  return database;
}

describe("accounts on SQLite while the application writes to the same file", () => {
  it("[TC-PDADMIN-062] signs a person up when something else is stored while the password is hashed", async () => {
    const file = join(folder(), "auth.sqlite");
    const database = await migrated(file);
    const application = other(file);
    const auth = betterAuth(options(database, { hashing: application.write }));
    const { user } = await signUp(auth, "person@example.com");
    expect(application.writes).toBe(1);
    expect((await signIn(auth, "person@example.com")).user.id).toBe(user.id);
  });

  it("[TC-PDADMIN-063] lets the application store something at once after the user was stored and before the session is", async () => {
    const file = join(folder(), "auth.sqlite");
    const database = await migrated(file);
    const application = other(file);
    let users = 0;
    const auth = betterAuth(options(database, {
      userStored: () => {
        users = (application.connection.query('SELECT count(*) AS n FROM "user"').get() as { n: number }).n;
        // Throws SQLITE_BUSY when the sign-up holds the write lock: this connection waits for nothing.
        application.write();
      },
    }));
    await signUp(auth, "person@example.com");
    expect([users, application.writes]).toEqual([1, 1]);
  });

  it("[TC-PDADMIN-069] signs up and in while the application has a transaction open, and the server goes on meanwhile", async () => {
    const file = join(folder(), "auth.sqlite");
    const database = await migrated(file);
    const { connection } = other(file);
    let held = 0;
    // ⚠ THE END IS ON A TIMER OF THIS THREAD. A wait that slept on it, as SQLite's own does, would keep it from ending.
    const hold = (): void => {
      held += 1;
      connection.run("BEGIN IMMEDIATE");
      setTimeout(() => connection.run("COMMIT"), 100);
    };
    const auth = betterAuth(options(database, { hashing: hold, userStored: hold }));
    const { user } = await signUp(auth, "person@example.com");
    expect((await signIn(auth, "person@example.com")).user.id).toBe(user.id);
    // Before the person is stored, and before each of the two sessions.
    expect(held).toBe(3);
  });

  it("[TC-PDADMIN-064] refuses an address that has an account, and makes one account of two sign-ups at once", async () => {
    const database = await migrated(join(folder(), "auth.sqlite"));
    const auth = betterAuth(options(database));
    await signUp(auth, "taken@example.com");
    const again = await signUp(auth, "taken@example.com").then(() => null, (error: { body?: { code?: string } }) => error.body?.code);
    expect(again).toBe("USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL");

    const both = await Promise.allSettled([signUp(auth, "twice@example.com"), signUp(auth, "twice@example.com")]);
    expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const count = (table: string): number => (database.query(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n;
    expect([count("user"), count("account")]).toEqual([2, 2]);
    expect((await signIn(auth, "twice@example.com")).user.id).not.toBe("");
  });

  it("[TC-PDADMIN-066] keeps the accounts of a file the plain handle made, and their dates and flags", async () => {
    const file = join(folder(), "auth.sqlite");
    const before = connect(file);
    await (await getMigrations(options(before, {}, true))).runMigrations();
    const old = betterAuth(options(before, {}, true));
    const { user } = await signUp(old, "before@example.com");
    const read = async (auth: typeof old): Promise<unknown> =>
      (await auth.$context).internalAdapter.findUserByEmail("before@example.com", { includeAccounts: true });
    const stored = await read(old);

    const after = connect(file);
    const migrations = await getMigrations(options(after));
    expect([migrations.toBeCreated, migrations.toBeAdded]).toEqual([[], []]);
    const auth = betterAuth(options(after));
    expect((await signIn(auth, "before@example.com")).user.id).toBe(user.id);
    expect(stored).toMatchObject({ user: { emailVerified: false, createdAt: expect.any(Date) } });
    expect(await read(auth)).toEqual(stored);
  });
});

/** Runs a script of the API in a process of its own. What it logged counts only when it failed. */
async function run(script: string, env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: API, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "", NODE_ENV: "development",
      BETTER_AUTH_SECRET: "0".repeat(64), BETTER_AUTH_URL: "http://127.0.0.1:5002", ...env,
    },
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out: out.trim(), err: code === 0 ? "" : err };
}

describe("the database option of the sign-in library", () => {
  it("[TC-PDADMIN-065] keeps transactions on PostgreSQL, where a sign-up stays one transaction", async () => {
    // db.ts itself, in a process of its own: it reads the database its environment names and connects when asked.
    const script = `
      const { authDatabase } = await import("./src/auth/db");
      console.log(JSON.stringify({ type: authDatabase.type, transaction: authDatabase.transaction }));
      process.exit(0);`;
    expect(await run(script, { DATABASE_PROVIDER: "postgres", DATABASE_URL: "postgres://nobody@127.0.0.1:9/none" }))
      .toEqual({ code: 0, out: '{"type":"postgres","transaction":true}', err: "" });
  }, 20_000);

  it("[TC-PDADMIN-067] opens no transaction on SQLite in the desktop build either", async () => {
    // The build's own module, in a process of its own: it opens the database its environment names.
    const script = `
      const { auth } = await import("./src/desktop/profile/auth");
      const { sqliteDatabase } = await import("./src/auth/db");
      const { getMigrations } = await import("better-auth/db/migration");
      const { Database } = await import("bun:sqlite");
      await (await getMigrations(auth.options)).runMigrations();
      const application = new Database(process.env.DATABASE_URL.slice("sqlite://".length));
      application.run("PRAGMA busy_timeout = 0");
      application.run("CREATE TABLE written (n INTEGER)");
      const { adapter } = await auth.$context;
      const now = new Date();
      const said = await adapter.transaction(async (steps) => {
        const user = await steps.create({ model: "user", data: { name: "Local", email: "local@example.com", emailVerified: true, createdAt: now, updatedAt: now } });
        const open = sqliteDatabase.inTransaction;
        application.run("INSERT INTO written VALUES (1)");
        const session = await steps.create({ model: "session", data: { userId: user.id, token: "a-token", expiresAt: now, createdAt: now, updatedAt: now } });
        return { open, session: session.token };
      }).catch((error) => error.code);
      console.log(JSON.stringify(said));
      process.exit(0);`;
    expect(await run(script, { DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(folder(), "desktop.sqlite")}` }))
      .toEqual({ code: 0, out: '{"open":false,"session":"a-token"}', err: "" });
  }, 20_000);
});
