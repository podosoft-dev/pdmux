import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateEnv } from "../config/env.validation";
import { PROVIDERS } from "../config/providers";
import { databaseUrl } from "./database";
import { FormerSqliteFileError } from "./sqlite-file";

const API = join(__dirname, "../..");
const env = validateEnv({});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "podokit-sqlite-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A database with Better Auth's user table and that many accounts. */
function database(path: string, accounts: number): void {
  const file = new Database(path, { create: true });
  file.run("PRAGMA journal_mode = WAL");
  file.run(`CREATE TABLE "user" ("id" text, "email" text, "emailVerified" integer)`);
  for (let index = 0; index < accounts; index += 1) file.run(`INSERT INTO "user" VALUES ('${index}', 'a@example.com', 0)`);
  file.close();
}

function refusal(url: string, settings: Record<string, string> = {}): string | undefined {
  try {
    databaseUrl({ ...env, ...validateEnv({ DATABASE_URL: url, ...settings }) }, "sqlite");
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(FormerSqliteFileError);
    return (error as Error).message;
  }
}

/** Runs the command a refusal quotes. */
async function run(message: string | undefined): Promise<void> {
  const command = /with `(.+?)`, or/.exec(message ?? "")?.[1] ?? "exit 1";
  expect(await Bun.spawn(["sh", "-c", command], { cwd: root }).exited).toBe(0);
}

// Better Auth and migrate:all took the first for `<root>/app.db?mode=rwc`, the API for `<root>/app.db`.
describe("a SQLite URL whose accounts are in the file it named before", () => {
  it("is refused until the file is moved, and the accounts are found then", async () => {
    const url = `sqlite://${root}/app.db?mode=rwc`;
    const from = join(root, "app.db?mode=rwc");
    const to = join(root, "app.db");
    database(from, 1);
    const message = refusal(url);
    expect(message).toContain(to);
    expect(message).toContain(from);
    expect(message).toContain(`DATABASE_URL=${pathToFileURL(from).href}`);
    expect(message).not.toContain("\n");
    expect(readdirSync(root)).toEqual(["app.db?mode=rwc"]);
    expect(refusal(url, { SQLITE_IGNORE_FORMER_FILE: "true" })).toBeUndefined();
    expect(refusal(pathToFileURL(from).href)).toBeUndefined();

    await run(message);
    expect(refusal(url)).toBeUndefined();
    const moved = new Database(to, { readonly: true });
    expect(moved.query(`SELECT count(*) AS "n" FROM "user"`).get()).toEqual({ n: 1 });
    moved.close();
  });

  it("is compared with the file that the API opens for `file://` and a path that is not absolute", () => {
    // `file://..<root>/app.db` was `<root>/app.db` before, and is `..<root>/app.db` now.
    const from = join(root, "app.db");
    database(from, 1);
    const url = `file://..${from}`;
    const message = refusal(url);
    expect(message).toContain(`DATABASE_URL names ${resolve(`..${from}`)}, which has no accounts`);
    expect(message).toContain(`used ${from} for this URL before`);
  });

  it("moves what is only in the write-ahead log with the file", async () => {
    const from = join(root, "app.db?mode=rwc");
    database(from, 0);
    // A process that was killed leaves the log behind.
    const script = `const { Database } = require("bun:sqlite"); const file = new Database(process.argv[1]);
      file.run("INSERT INTO user VALUES ('1', 'a@example.com', 0)"); process.kill(process.pid, "SIGKILL")`;
    await Bun.spawn([process.execPath, "-e", script, from]).exited;
    const url = `sqlite://${root}/app.db?mode=rwc`;
    await run(refusal(url));
    const moved = new Database(join(root, "app.db"), { readonly: true });
    expect(moved.query(`SELECT count(*) AS "n" FROM "user"`).get()).toEqual({ n: 1 });
    moved.close();
  });

  it.skipIf(!Bun.which("sqlite3"))("is merged into a file that already holds something else", async () => {
    const url = `sqlite://${root}/app.db?mode=rwc`;
    database(join(root, "app.db?mode=rwc"), 2);
    const current = new Database(join(root, "app.db"), { create: true });
    current.run(`CREATE TABLE "podokit_job" ("id" text)`);
    current.run(`INSERT INTO "podokit_job" VALUES ('j1')`);
    await run(refusal(url));
    expect(refusal(url)).toBeUndefined();
    expect(current.query(`SELECT (SELECT count(*) FROM "user") AS "users", (SELECT count(*) FROM "podokit_job") AS "jobs"`).get())
      .toEqual({ users: 2, jobs: 1 });
    current.close();
  });

  it.skipIf(PROVIDERS.database !== "sqlite" || process.platform === "win32")("stops migrate:all and the API before they create a file", async () => {
    database(join(root, "app.db"), 1);
    // It is taken from the root of the file system before, and from the API's folder now.
    const path = join(root, "app.db").slice(1);
    const top = join(API, path.split("/")[0] ?? "");
    const existed = existsSync(top);
    for (const entry of ["scripts/run-migrations.mjs", "src/database/migrate.ts", "src/main.ts"]) {
      const child = Bun.spawn([process.execPath, entry], {
        cwd: API,
        env: { ...process.env, DATABASE_URL: `file:${path}`, PORT: "0" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [output, errors, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect([entry, code, output, errors.trimEnd().split("\n").length]).toEqual([entry, 1, "", 1]);
      expect(errors).toContain(`DATABASE_URL names ${resolve(API, path)}`);
      expect(errors).toContain(`used /${path} for this URL before`);
    }
    expect(existsSync(top)).toBe(existed);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("is refused when that file exists and cannot be read", () => {
    const from = join(root, "app.db?mode=rwc");
    database(from, 1);
    chmodSync(from, 0o000);
    const message = refusal(`sqlite://${root}/app.db?mode=rwc`);
    expect(message).toContain("cannot be read (SQLITE_CANTOPEN)");
    expect(message).toContain("SQLITE_IGNORE_FORMER_FILE=true");
  });
});

describe("a SQLite URL that leaves no accounts behind", () => {
  const url = (): string => `sqlite://${root}/app.db?mode=rwc`;
  const from = (): string => join(root, "app.db?mode=rwc");

  it("passes without a former file, and creates nothing", () => {
    expect(refusal(url())).toBeUndefined();
    expect(refusal(`file:${join(root, "data/app.db").slice(1)}`)).toBeUndefined();
    expect(refusal("file::memory:")).toBeUndefined();
    expect(readdirSync(root)).toEqual([]);
  });

  it("passes when that file has no accounts or is something else", () => {
    database(from(), 0);
    expect(refusal(url())).toBeUndefined();
    rmSync(from());
    const other = new Database(from(), { create: true });
    other.run(`CREATE TABLE "user" ("id" text)`);
    other.run(`INSERT INTO "user" VALUES ('not an account')`);
    other.close();
    expect(refusal(url())).toBeUndefined();
    rmSync(from());
    writeFileSync(from(), "not a database, but long enough to be read as the header of one".repeat(20));
    expect(refusal(url())).toBeUndefined();
    rmSync(from());
    mkdirSync(from());
    expect(refusal(url())).toBeUndefined();
  });

  it("passes when the file it names now has accounts, or is the same one", () => {
    database(from(), 1);
    database(join(root, "app.db"), 1);
    expect(refusal(url())).toBeUndefined();
    rmSync(join(root, "app.db"));
    symlinkSync(from(), join(root, "app.db"));
    expect(refusal(url())).toBeUndefined();
  });

  it("passes when the URL names the same file as before", () => {
    database(join(root, "app.db"), 1);
    for (const same of [`sqlite://${root}/app.db`, `file://${root}/app.db`, `file:${root}/app.db`, `sqlite://${relative(process.cwd(), root)}/app.db`]) {
      expect(refusal(same)).toBeUndefined();
    }
  });
});
