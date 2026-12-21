import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { hashPassword } from "better-auth/crypto";
import { getMigrations } from "better-auth/db/migration";
import { sql } from "kysely";
import { sqliteAuthDatabase } from "./sqlite-auth-database";

const PASSWORD = "password-0123456789";
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A new database file with the authentication tables, created through the given option, and its handle. */
async function migrated(
  database: (handle: Database) => BetterAuthOptions["database"] = sqliteAuthDatabase,
): Promise<{ file: string; handle: Database }> {
  const root = mkdtempSync(join(tmpdir(), "sqlite-auth-database-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "auth.sqlite");
  const handle = connect(file);
  handle.run("PRAGMA journal_mode = WAL");
  await (await getMigrations(options(database(handle)))).runMigrations();
  return { file, handle };
}

function connect(file: string): Database {
  const database = new Database(file, { create: true, strict: true });
  cleanups.push(() => database.close());
  return database;
}

interface During {
  /** Runs after a password was hashed, which is after the address was looked up. */
  hashed?: () => void;
  /** Runs after the user and the password were stored, before the session is. */
  stored?: () => void;
}

function options(database: BetterAuthOptions["database"], { hashed, stored }: During = {}): BetterAuthOptions {
  return {
    database,
    secret: "sqlite-auth-database-test-secret-32-characters",
    baseURL: "http://localhost:5002",
    emailAndPassword: {
      enabled: true,
      password: {
        hash: async (password) => {
          const hash = await hashPassword(password);
          hashed?.();
          return hash;
        },
      },
    },
    databaseHooks: { session: { create: { before: async () => stored?.() } } },
    logger: { disabled: true },
  };
}

type Auth = ReturnType<typeof betterAuth>;

async function signUp(auth: Auth, email: string): Promise<string> {
  return (await auth.api.signUpEmail({ body: { email, password: PASSWORD, name: "A" } })).user.id;
}

async function signIn(auth: Auth, email: string): Promise<string> {
  return (await auth.api.signInEmail({ body: { email, password: PASSWORD } })).user.id;
}

function count(database: Database, table: string): number {
  return database.query<{ n: number }, []>(`SELECT count(*) AS n FROM "${table}"`).get()?.n ?? 0;
}

/** The application's own connection to the file. It never waits for a lock, so a held one fails the write. */
function application(file: string): { connection: Database; write: () => void } {
  const connection = connect(file);
  connection.run("PRAGMA busy_timeout = 0");
  connection.run("CREATE TABLE note (text TEXT NOT NULL)");
  return { connection, write: () => void connection.run("INSERT INTO note VALUES ('written')") };
}

describe("accounts on SQLite while the application writes to the same file", () => {
  it("signs a person up when something else is stored while the password is hashed", async () => {
    const { file, handle } = await migrated();
    const app = application(file);
    const auth = betterAuth(options(sqliteAuthDatabase(handle), { hashed: app.write }));
    const id = await signUp(auth, "person@example.com");
    expect(count(app.connection, "note")).toBe(1);
    expect(await signIn(auth, "person@example.com")).toBe(id);
  });

  it("holds no write lock between the steps of a sign-up", async () => {
    const { file, handle } = await migrated();
    const app = application(file);
    let users = 0;
    const auth = betterAuth(options(sqliteAuthDatabase(handle), {
      stored: () => {
        users = count(app.connection, "user");
        app.write();
      },
    }));
    await signUp(auth, "person@example.com");
    expect([users, count(app.connection, "note")]).toEqual([1, 1]);
  });

  it("makes one account of two sign-ups with one address, and refuses a third", async () => {
    const { handle } = await migrated();
    const auth = betterAuth(options(sqliteAuthDatabase(handle)));
    const both = await Promise.allSettled([signUp(auth, "twice@example.com"), signUp(auth, "twice@example.com")]);
    expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const third = await signUp(auth, "twice@example.com").catch((error: { body?: { code?: string } }) => error.body?.code);
    expect(third).toBe("USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL");
    expect([count(handle, "user"), count(handle, "account")]).toEqual([1, 1]);
  });

  it("reads the accounts and the tables that the plain handle stored", async () => {
    const { file, handle } = await migrated((plain) => plain);
    const before = betterAuth(options(handle));
    const id = await signUp(before, "before@example.com");
    const read = async (auth: Auth): Promise<unknown> =>
      (await auth.$context).internalAdapter.findUserByEmail("before@example.com", { includeAccounts: true });
    const stored = await read(before);
    expect(stored).toMatchObject({ user: { emailVerified: false, createdAt: expect.any(Date) } });

    const after = options(sqliteAuthDatabase(connect(file)));
    const { toBeCreated, toBeAdded } = await getMigrations(after);
    expect([toBeCreated, toBeAdded]).toEqual([[], []]);
    const auth = betterAuth(after);
    expect(await read(auth)).toEqual(stored);
    expect(await signIn(auth, "before@example.com")).toBe(id);
  });

  it("waits for the application's transaction, while session lookups go on", async () => {
    const { file, handle } = await migrated();
    const app = application(file);
    const auth = betterAuth(options(sqliteAuthDatabase(handle)));
    const context = await auth.$context;
    app.connection.run("BEGIN IMMEDIATE");
    app.write();
    let signedUp = false;
    const person = signUp(auth, "person@example.com").then((id) => {
      signedUp = true;
      return id;
    });
    // Long enough for the sign-up to hash the password and to meet the lock.
    for (let waited = 0; waited < 400; waited += 20) {
      await context.internalAdapter.findSession("nobody");
      await Bun.sleep(20);
    }
    expect([signedUp, count(app.connection, "user")]).toEqual([false, 0]);
    app.connection.run("COMMIT");
    const id = await person;
    expect(await signIn(auth, "person@example.com")).toBe(id);
    expect([count(handle, "user"), count(handle, "note")]).toEqual([1, 1]);
  });

  it("keeps other statements out of a transaction opened on the same handle", async () => {
    const { file, handle } = await migrated();
    const app = application(file);
    const { db } = sqliteAuthDatabase(handle);
    const insert = (text: string) => sql`INSERT INTO note VALUES (${text})`;
    app.connection.run("BEGIN IMMEDIATE");
    setTimeout(() => app.connection.run("COMMIT"), 30);
    let beside: Promise<unknown> | undefined;
    const failed = await db.transaction().execute(async (trx) => {
      await insert("rolled back").execute(trx);
      beside = insert("beside").execute(db);
      await Bun.sleep(10);
      throw new Error("stop");
    }).catch((error: Error) => error.message);
    await beside;
    await db.transaction().execute(async (trx) => { await insert("inside").execute(trx); });
    const notes = app.connection.query<{ text: string }, []>("SELECT text FROM note").all().map((row) => row.text);
    expect([failed, notes]).toEqual(["stop", ["beside", "inside"]]);
  });

  it("commits once nobody reads a file that is not in WAL mode", async () => {
    const { file, handle } = await migrated();
    handle.run("PRAGMA journal_mode = DELETE");
    const app = application(file);
    const { db } = sqliteAuthDatabase(handle);
    await db.transaction().execute(async (trx) => {
      await sql`INSERT INTO note VALUES ('stored')`.execute(trx);
      app.connection.run("BEGIN");
      expect(count(app.connection, "note")).toBe(0);
      setTimeout(() => app.connection.run("COMMIT"), 30);
    });
    expect(count(app.connection, "note")).toBe(1);
  });
});
