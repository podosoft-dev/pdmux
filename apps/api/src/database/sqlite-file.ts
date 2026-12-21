import { constants, Database } from "bun:sqlite";
import { type BigIntStats, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function isSqliteUrl(url: string): boolean {
  return url === ":memory:" || /^(?:sqlite|file):/.test(url);
}

/** The path of a `file:///` URL, or undefined for one that Bun does not take for a local file's. */
function localFile(url: string): string | undefined {
  if (!url.startsWith("file://")) return undefined;
  try {
    return fileURLToPath(url);
  } catch {
    return undefined;
  }
}

/**
 * The file a SQLite URL names, read as Bun's `SQL` reads the URL, or `:memory:`.
 * What follows `file://` is a path as it is written when it names no local file as
 * a URL: `file://data/app.db` is `data/app.db` in the current folder, not `/app.db`
 * of a host called `data`.
 */
export function sqliteFile(url: string): string {
  if (!isSqliteUrl(url)) throw new Error("SQLite database URL must use sqlite:, file:, or :memory:");
  const path = localFile(url) ?? url.replace(/^(?:sqlite:\/\/|sqlite:|file:\/\/|file:)/, "").replace(/\?.*$/s, "");
  return path === "" || url === "sqlite:memory" ? ":memory:" : path;
}

/**
 * The file that the migrations and Better Auth opened for `url` before they read
 * it as the API does, or undefined for a URL they refused.
 */
function formerSqliteFile(url: string): string | undefined {
  if (url === ":memory:" || url === "sqlite://:memory:") return undefined;
  if (url.startsWith("sqlite://")) return url.slice("sqlite://".length) || undefined;
  if (!url.startsWith("file:")) return undefined;
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return undefined;
  }
}

/** Undefined also for a path in a folder that this user may not look into: nothing says then that a file is there. */
function statOf(path: string): BigIntStats | undefined {
  try {
    return statSync(path, { bigint: true });
  } catch {
    return undefined;
  }
}

/** What was committed and is not in the file itself yet is in these, beside it. */
function pendingFiles(path: string): string[] {
  return ["-wal", "-journal"].filter((suffix) => (statOf(path + suffix)?.size ?? 0n) > 0n);
}

/**
 * Opens a file to read it. To read one in WAL mode SQLite creates files beside it,
 * unless it is told that nobody writes to it, which needs no more than permission
 * to read the file.
 */
function openToRead(path: string): Database {
  if (pendingFiles(path).length > 0) return new Database(path, { readonly: true });
  return new Database(`${pathToFileURL(path).href}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
}

/** Whether a file has a row in Better Auth's user table, or the code of the error that keeps it from being read. */
function holdsAccounts(path: string): boolean | string {
  let database: Database | undefined;
  try {
    database = openToRead(path);
    database.run("PRAGMA busy_timeout = 5000");
    // Qualified, because SQLite reads an unknown double-quoted name as a string.
    return database.query(`SELECT "user"."emailVerified" FROM "user" LIMIT 1`).get() !== null;
  } catch (error) {
    const { code } = error as { code?: unknown };
    // No such table or column, or not a database at all.
    if (code === "SQLITE_ERROR" || code === "SQLITE_NOTADB") return false;
    return typeof code === "string" ? code : "no code";
  } finally {
    database?.close();
  }
}

function shellWord(text: string): string {
  return /^[\w./:@%+=-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

function moveCommand(from: string, to: string): string {
  return [
    `mkdir -p ${shellWord(dirname(to))}`,
    ...["", ...pendingFiles(from)].map((suffix) => `mv ${shellWord(from + suffix)} ${shellWord(to + suffix)}`),
  ].join(" && ");
}

/** The accounts of this app are in a file that its DATABASE_URL named before and does not name now. */
export class FormerSqliteFileError extends Error {}

/**
 * Throws when starting with `url` would leave the accounts behind. The migrations
 * and Better Auth once took `file:data/app.db` for `/data/app.db`, for example,
 * while the API opened `data/app.db` in its own folder; now all of them open that
 * one. Without this an app whose accounts are in `/data/app.db` would start with
 * none after an update, and say nothing.
 *
 * Only reads both files, and creates none. Everybody else passes: a URL that always
 * named one file, two paths to the same file, accounts in the file it names now, and
 * a former file that does not exist or has no accounts. One that exists and cannot be
 * read does not pass: an app that ran with it ran as a user who could.
 */
export function assertNoFormerSqliteFile(url: string): void {
  const former = formerSqliteFile(url);
  if (former === undefined) return;
  const from = resolve(former);
  const current = sqliteFile(url);
  const to = current === ":memory:" ? undefined : resolve(current);
  if (from === to) return;
  const source = statOf(from);
  if (!source?.isFile()) return;
  const target = to === undefined ? undefined : statOf(to);
  if (target && target.dev === source.dev && target.ino === source.ino) return;
  // When this one cannot be read, the app says so itself as it opens it.
  if (to !== undefined && target && holdsAccounts(to) !== false) return;
  const accounts = holdsAccounts(from);
  if (accounts === false) return;

  const before = `migrate:all and Better Auth used ${from} for this URL before`;
  const without = "set SQLITE_IGNORE_FORMER_FILE=true to start without it";
  if (accounts !== true) {
    throw new FormerSqliteFileError(
      `DATABASE_URL names ${to ?? "a database in memory"}, which has no accounts, but ${before}, and that file cannot be ` +
        `read (${accounts}): let this user read and write it and start again, or ${without}`,
    );
  }
  const keep = `set DATABASE_URL=${pathToFileURL(from).href} to use that file where it is`;
  let bring = "";
  if (to !== undefined) {
    bring = target && target.size > 0n
      ? `stop the API and merge it into the other with \`sqlite3 ${shellWord(from)} .dump | sqlite3 ${shellWord(to)}\`, or `
      : `stop the API and move it with \`${moveCommand(from, to)}\`, or `;
  }
  throw new FormerSqliteFileError(
    `DATABASE_URL names ${to ?? "a database in memory"}, which has no accounts, but ${before}, and the accounts are there: ` +
      `${bring}${keep}, or ${without}`,
  );
}
