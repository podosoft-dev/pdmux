import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueryFailedError } from "typeorm";
import { beginSqliteTransaction, isSqliteBusy, SqliteBusyError, waitingSqlite, whileSqliteBusy } from "./sqlite-wait";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Connections {
  file: string;
  /** The connection under test. */
  sql: SQL;
  /** Another connection of this process, as an application opens for itself. It never waits for a lock. */
  other: Database;
  notes: () => string[];
  /** How many connections `sql` has made. */
  opened: () => number;
}

async function connections(): Promise<Connections> {
  const root = mkdtempSync(join(tmpdir(), "sqlite-wait-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "app.sqlite");
  const other = new Database(file, { create: true, strict: true });
  cleanups.push(() => other.close());
  other.run("PRAGMA journal_mode = WAL");
  other.run("CREATE TABLE note (text TEXT NOT NULL)");
  let opened = 0;
  const open = (): SQL => {
    opened += 1;
    return new SQL(`sqlite://${file}`, { adapter: "sqlite" });
  };
  const sql = waitingSqlite(open(), open);
  cleanups.push(() => sql.close());
  const notes = (): string[] =>
    other.query<{ text: string }, []>("SELECT text FROM note ORDER BY rowid").all().map((row) => row.text);
  return { file, sql, other, notes, opened: () => opened };
}

/** Keeps a transaction open on `connection` for `ms`, as one that awaits something does. */
async function hold(connection: Database, ms: number): Promise<void> {
  connection.run("BEGIN IMMEDIATE");
  connection.run("INSERT INTO note VALUES ('held')");
  await Bun.sleep(ms);
  connection.run("COMMIT");
}

function busy(): Error {
  return Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
}

describe("a statement on SQLite while another connection has a transaction open", () => {
  it("waits for the transaction and lets the server go on meanwhile", async () => {
    const { sql, other, notes } = await connections();
    let turns = 0;
    const timer = setInterval(() => { turns += 1; }, 5);
    cleanups.push(() => clearInterval(timer));
    const held = hold(other, 100);
    await sql`INSERT INTO note VALUES (${"written"})`;
    expect(turns).toBeGreaterThan(3);
    await held;
    expect(notes()).toEqual(["held", "written"]);
  });

  it("stores each of many waiting writes once", async () => {
    const { sql, other, notes } = await connections();
    const held = hold(other, 50);
    await Promise.all(Array.from({ length: 200 }, (_, index) => sql`INSERT INTO note VALUES (${`n${index}`})`));
    await held;
    expect(new Set(notes()).size).toBe(201);
    expect(notes()).toHaveLength(201);
  });

  it("reads without waiting", async () => {
    const { sql, other } = await connections();
    const held = hold(other, 100);
    let ended = false;
    void held.then(() => { ended = true; });
    expect([...await sql`SELECT count(*) AS n FROM note`.values()]).toEqual([[0]]);
    expect(ended).toBe(false);
    await held;
  });

  it("repeats a query with its fragments, its lists, and the form it was asked for", async () => {
    const { sql, other } = await connections();
    other.run("INSERT INTO note VALUES ('a'), ('b'), ('c')");
    const during = async (run: () => Promise<Iterable<unknown>>): Promise<unknown[]> => {
      const held = hold(other, 30);
      const rows = await run();
      await held;
      return [...rows];
    };
    const named = sql`WHERE text IN ${sql(["a", "b"])}`;
    const rows = await during(() => sql`UPDATE note SET text = text || ${"!"} ${named} RETURNING text`.values());
    expect(rows).toEqual([["a!"], ["b!"]]);
    expect(await during(() => sql.unsafe("DELETE FROM note WHERE text = ? RETURNING text", ["c"])))
      .toEqual([{ text: "c" }]);
    let finished = false;
    await during(() => sql`INSERT INTO note ${sql([{ text: "d" }])}`.execute().finally(() => { finished = true; }));
    expect(finished).toBe(true);
    expect([...await sql`SELECT text FROM note WHERE text <> 'held' ORDER BY text`.values()])
      .toEqual([["a!"], ["b!"], ["d"]]);
  });

  it("passes an error that is not about a lock on at once", async () => {
    const { sql } = await connections();
    let runs = 0;
    await expect(whileSqliteBusy(() => { runs += 1; throw new Error("no such table"); })).rejects.toThrow("no such table");
    expect(runs).toBe(1);
    const message = await sql`INSERT INTO missing VALUES (1)`.catch((error: Error) => error.message);
    expect(message).toContain("no such table: missing");
  });

  it("does not repeat a text with several statements, whose first may be stored already", async () => {
    const { sql, other, notes } = await connections();
    const twice = "INSERT INTO note VALUES ('one'); INSERT INTO note VALUES ('two')";
    const held = hold(other, 50);
    const error: unknown = await sql.unsafe(twice).then(() => undefined, (reason: unknown) => reason);
    expect(isSqliteBusy(error)).toBe(true);
    await held;
    await sql.unsafe(twice);
    expect(notes()).toEqual(["held", "one", "two"]);
  });

  it("waits with one statement whose text only looks like several", async () => {
    const { sql, other, notes } = await connections();
    const held = hold(other, 50);
    await Promise.all([
      sql.unsafe("INSERT INTO note VALUES ('it''s one; not two')"),
      sql.unsafe('INSERT INTO "note" ("text") VALUES (\'a\'); -- ends here; really'),
      sql.unsafe("INSERT INTO [note] /* one; */ VALUES ('b');; /* and nothing after it */"),
      sql`INSERT INTO note VALUES ('c;d')`,
    ]);
    await held;
    expect(notes().sort()).toEqual(["a", "b", "c;d", "held", "it's one; not two"]);
  });

  it("does not take several statements for one because of a quote or a comment before them", async () => {
    const { sql, other } = await connections();
    const held = hold(other, 50);
    for (const text of [
      "INSERT INTO note VALUES ('--'); INSERT INTO note VALUES ('two')",
      "INSERT INTO note VALUES ('/*'); INSERT INTO note VALUES ('two') /* ' */",
      "INSERT INTO note VALUES ('one') -- it's\n; INSERT INTO note VALUES ('two')",
    ]) {
      const error: unknown = await sql.unsafe(text).then(() => undefined, (reason: unknown) => reason);
      expect(isSqliteBusy(error)).toBe(true);
      expect(error).not.toBeInstanceOf(SqliteBusyError);
    }
    await held;
  });

  it("does not store a query that is cancelled while it waits, and refuses it as Bun does", async () => {
    const { sql, other, notes } = await connections();
    const held = hold(other, 50);
    const waiting = sql`INSERT INTO note VALUES ('cancelled')`.execute();
    const outcome = waiting.then(() => "stored", (error: { code?: string }) => error.code);
    await Bun.sleep(20);
    waiting.cancel();
    expect(await outcome).toBe("ERR_SQLITE_QUERY_CANCELLED");
    await held;
    await Bun.sleep(20);
    expect(notes()).toEqual(["held"]);
  });
});

describe("the limit of a wait for SQLite", () => {
  it("refuses a write that waits for the transaction it was awaited in, and says what to do", async () => {
    const { file, other, notes } = await connections();
    const plain = new SQL(`sqlite://${file}`, { adapter: "sqlite" });
    cleanups.push(() => plain.close());
    other.run("BEGIN IMMEDIATE");
    other.run("INSERT INTO note VALUES ('outer')");
    const error: unknown = await whileSqliteBusy(() => plain`INSERT INTO note VALUES ('inner')`, 60)
      .then(() => undefined, (reason: unknown) => reason);
    other.run("COMMIT");
    expect(error).toBeInstanceOf(SqliteBusyError);
    expect(error).toMatchObject({ code: "SQLITE_BUSY", cause: { code: "SQLITE_BUSY" } });
    expect((error as Error).message).toContain("make it after the transaction has ended");
    expect(notes()).toEqual(["outer"]);
  });

  it("is not started again by a wait around a wait", async () => {
    let runs = 0;
    const inner = (): Promise<never> => whileSqliteBusy(() => { runs += 1; throw busy(); }, 0);
    await expect(whileSqliteBusy(inner, 1_000)).rejects.toBeInstanceOf(SqliteBusyError);
    expect(runs).toBe(1);
  });

  it("recognizes a lock by the error's code, also inside TypeORM's error", () => {
    expect(isSqliteBusy(busy())).toBe(true);
    expect(isSqliteBusy(Object.assign(new Error("x"), { code: "SQLITE_BUSY_SNAPSHOT" }))).toBe(true);
    expect(isSqliteBusy(new QueryFailedError("INSERT", [], busy()))).toBe(true);
    expect(isSqliteBusy({ driverError: busy() })).toBe(true);
    expect(isSqliteBusy(Object.assign(new Error("x"), { code: "SQLITE_CONSTRAINT" }))).toBe(false);
    expect(isSqliteBusy(undefined)).toBe(false);
  });
});

describe("a transaction on SQLite beside other connections", () => {
  it("waits for its turn and runs its callback once", async () => {
    const { sql, other, notes } = await connections();
    const held = hold(other, 50);
    let runs = 0;
    const result = await sql.begin(async (tx) => {
      runs += 1;
      await tx`INSERT INTO note VALUES ('inside')`;
      return "done";
    });
    await held;
    expect([result, runs, notes()]).toEqual(["done", 1, ["held", "inside"]]);
  });

  it("is not refused at its first write by what was stored since it began", async () => {
    const { sql, other, notes } = await connections();
    await sql.begin(async (tx) => {
      await tx`SELECT count(*) FROM note`;
      // The transaction holds the write lock already, so this one waits for it.
      void whileSqliteBusy(() => other.run("INSERT INTO note VALUES ('beside')"));
      await Bun.sleep(5);
      await tx`INSERT INTO note VALUES ('inside')`;
    });
    await Bun.sleep(30);
    expect(notes()).toEqual(["inside", "beside"]);
  });

  it("never runs its callback again, also when the callback fails because of a lock", async () => {
    const { sql, notes } = await connections();
    let runs = 0;
    const error: unknown = await sql.begin(async (tx) => {
      runs += 1;
      await tx`INSERT INTO note VALUES ('rolled back')`;
      throw busy();
    }).then(() => undefined, (reason: unknown) => reason);
    expect([isSqliteBusy(error), error instanceof SqliteBusyError, runs, notes()]).toEqual([true, false, 1, []]);
  });

  it("leaves the write lock alone when the caller asks for a deferred one", async () => {
    const { sql, other, notes } = await connections();
    const count = await sql.begin("deferred", async (tx) => {
      other.run("INSERT INTO note VALUES ('beside')");
      return (await tx`SELECT count(*) AS n FROM note`.values())[0]?.[0] as number;
    });
    expect([count, notes()]).toEqual([1, ["beside"]]);
  });

  it("says that every connection is in use when too many transactions are open", async () => {
    const { sql, notes } = await connections();
    let close = (): void => undefined;
    const closed = new Promise<void>((resolve) => { close = resolve; });
    const readers = Array.from({ length: 8 }, () => sql.begin("deferred", async (tx) => {
      await tx`SELECT count(*) FROM note`;
      await closed;
    }));
    const error: unknown = await sql.begin(async () => undefined).then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(SqliteBusyError);
    expect((error as Error).message).toContain("All 8 connections for transactions were still in use after 5000 ms");
    expect((error as Error).message).not.toContain("locked");
    const tenth = sql.begin(async (tx) => { await tx`INSERT INTO note VALUES ('waited for a connection')`; });
    close();
    await Promise.all([...readers, tenth]);
    expect(notes()).toEqual(["waited for a connection"]);
  }, 10_000);

  it("lets waiting writes go first when one transaction follows another without a pause", async () => {
    const { sql, other, notes } = await connections();
    const transactions = 20;
    const loop = (async () => {
      for (let index = 0; index < transactions; index += 1) {
        await beginSqliteTransaction(() => void other.run("BEGIN IMMEDIATE"));
        other.run("INSERT INTO note VALUES ('loop')");
        await Bun.sleep(5);
        other.run("COMMIT");
      }
    })();
    await Bun.sleep(1);
    await Promise.all([
      sql`INSERT INTO note VALUES ('statement')`,
      sql.begin(async (tx) => { await tx`INSERT INTO note VALUES ('transaction')`; }),
    ]);
    const before = notes().filter((text) => text === "loop").length;
    await loop;
    expect(before).toBeLessThan(transactions / 2);
    expect(notes()).toHaveLength(transactions + 2);
  });
});

/** The table in a file, where each transaction has a connection of its own, and in memory, where all share one. */
async function inMemory(): Promise<{ sql: SQL; texts: () => Promise<string[]> }> {
  const sql = waitingSqlite(new SQL(":memory:", { adapter: "sqlite" }));
  cleanups.push(() => sql.close());
  await sql`CREATE TABLE note (text TEXT NOT NULL)`;
  return { sql, texts: async () => (await sql`SELECT text FROM note ORDER BY rowid`.values()).map(([text]: string[]) => text) };
}

async function inFile(): Promise<{ sql: SQL; texts: () => Promise<string[]> }> {
  const { sql, notes } = await connections();
  return { sql, texts: () => Promise.resolve(notes()) };
}

describe.each([["a file", inFile], ["memory", inMemory]] as const)("what the callback of a transaction in %s calls on the same `sql`", (_where, open) => {
  // As `jobs.enqueue()` and `notify()` do: they know nothing of the caller's transaction.
  const helper = (sql: SQL, text: string): Promise<unknown> => (async () => {
    await Bun.sleep(1);
    return sql`INSERT INTO note VALUES (${text})`;
  })();

  it("is part of the transaction, at once", async () => {
    const { sql, texts } = await open();
    const started = performance.now();
    const seen: unknown = await sql.begin(async (tx) => {
      await tx`INSERT INTO note VALUES ('tx')`;
      await sql`INSERT INTO note VALUES ('sql')`;
      await helper(sql, "helper");
      await sql.unsafe("INSERT INTO note VALUES ('one'); INSERT INTO note VALUES ('two')");
      return (await sql`SELECT count(*) FROM note`.values())[0]?.[0];
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(seen).toBe(5);
    expect(await texts()).toEqual(["tx", "sql", "helper", "one", "two"]);
  });

  it("is gone when the transaction is rolled back", async () => {
    const { sql, texts } = await open();
    const transaction = sql.begin(async () => {
      await Promise.all([helper(sql, "a"), helper(sql, "b")]);
      throw new Error("rolled back");
    });
    await expect(transaction).rejects.toThrow("rolled back");
    expect(await texts()).toEqual([]);
  });

  it("leaves what somebody else calls meanwhile out of it", async () => {
    const { sql, texts } = await open();
    const transaction = sql.begin(async () => {
      await helper(sql, "inside");
      await Bun.sleep(30);
      throw new Error("rolled back");
    });
    await Bun.sleep(5);
    const beside = helper(sql, "beside");
    await expect(transaction).rejects.toThrow("rolled back");
    await beside;
    expect(await texts()).toEqual(["beside"]);
  });

  it("makes a transaction inside it a savepoint, which fails alone", async () => {
    const { sql, texts } = await open();
    const inner = (text: string, fails: boolean): Promise<string> => sql.begin(async (tx) => {
      await tx`INSERT INTO note VALUES (${text})`;
      await helper(sql, `${text}, helper`);
      await sql.begin(() => helper(sql, `${text}, deeper`));
      if (fails) throw new Error(`${text} failed`);
      return text;
    }).catch((error: Error) => error.message);
    const started = performance.now();
    const results: unknown = await sql.begin(async () => {
      await sql`INSERT INTO note VALUES ('outer')`;
      return Promise.all([inner("first", false), inner("second", true), inner("third", false)]);
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(results).toEqual(["first", "second failed", "third"]);
    expect(await texts()).toEqual([
      "outer", "first", "first, helper", "first, deeper", "third", "third, helper", "third, deeper",
    ]);
  });

  it("finishes a transaction inside it that nobody awaits before it commits", async () => {
    const { sql, texts } = await open();
    await sql.begin(async () => {
      void sql.begin(async () => {
        await helper(sql, "first half");
        await helper(sql, "second half");
      });
    });
    expect(await texts()).toEqual(["first half", "second half"]);
  });

  it("stands on its own when it comes after the end of the transaction", async () => {
    const { sql, texts } = await open();
    const later: Array<Promise<unknown>> = [];
    for (const fails of [false, true]) {
      await sql.begin(async () => {
        // Nobody awaits these here: they come just before, at, or after the end.
        for (let turns = 0; turns < 40; turns += 1) {
          later.push((async () => {
            for (let turn = 0; turn < turns; turn += 1) await null;
            await sql`INSERT INTO note VALUES (${`${fails} ${turns}`})`;
          })());
        }
        later.push(Bun.sleep(10).then(() => helper(sql, `${fails} timer`)));
        later.push(Bun.sleep(10).then(() => sql.begin(() => helper(sql, `${fails} transaction`))));
        if (fails) throw new Error("rolled back");
      }).catch(() => undefined);
    }
    await Promise.all(later);
    const stored = new Set(await texts());
    for (let turns = 0; turns < 40; turns += 1) expect(stored).toContain(`false ${turns}`);
    for (const late of ["39", "timer", "transaction"]) {
      expect(stored).toContain(`false ${late}`);
      expect(stored).toContain(`true ${late}`);
    }
  });
});

describe("a statement on SQLite while a transaction of the same `sql` is open", () => {
  const failed = (transaction: Promise<unknown>): Promise<string> =>
    transaction.then(() => "committed", (error: Error) => error.message);

  it("is stored on its own: the transaction does not take it back", async () => {
    const { sql, notes } = await connections();
    const transaction = failed(sql.begin(async (tx) => {
      await tx`INSERT INTO note VALUES ('inside')`;
      await Bun.sleep(30);
      throw new Error("rolled back");
    }));
    await Bun.sleep(5);
    await Promise.all([
      sql`INSERT INTO note VALUES ('beside')`,
      sql.unsafe("INSERT INTO note VALUES ('unsafe')"),
      sql.unsafe("INSERT INTO note VALUES ('one'); INSERT INTO note VALUES ('two')"),
    ]);
    expect(await transaction).toBe("rolled back");
    expect(notes().sort()).toEqual(["beside", "one", "two", "unsafe"]);
  });

  it("reads at once, and only what is stored", async () => {
    const { sql } = await connections();
    let ended = false;
    const transaction = sql.begin(async (tx) => {
      await tx`INSERT INTO note VALUES ('inside')`;
      await Bun.sleep(50);
      expect([...await tx`SELECT text FROM note`.values()]).toEqual([["inside"]]);
    }).then(() => { ended = true; });
    await Bun.sleep(5);
    expect([...await sql`SELECT text FROM note`.values()]).toEqual([]);
    expect(ended).toBe(false);
    await transaction;
    expect([...await sql`SELECT text FROM note`.values()]).toEqual([["inside"]]);
  });

  it("keeps savepoints inside the transaction, and what its end decides", async () => {
    const { sql, notes } = await connections();
    const both = sql.begin(async (tx) => {
      await tx`INSERT INTO note VALUES ('outer')`;
      const inner = tx.savepoint(async (savepoint) => {
        await savepoint`INSERT INTO note VALUES ('taken back')`;
        await Bun.sleep(10);
        throw new Error("savepoint");
      });
      expect(await failed(inner)).toBe("savepoint");
      await tx.savepoint(async (savepoint) => { await savepoint`INSERT INTO note VALUES ('kept')`; });
    });
    await Bun.sleep(2);
    await sql`INSERT INTO note VALUES ('beside')`;
    await both;
    expect(notes()).toEqual(["outer", "kept", "beside"]);
  });

  it("builds a transaction's statement from fragments and lists of `sql`", async () => {
    const { sql, notes } = await connections();
    await sql.begin(async (tx) => {
      await tx`INSERT INTO note ${sql([{ text: "a" }, { text: "b" }])}`;
      await tx`DELETE FROM note ${sql`WHERE text IN ${sql(["a", "x"])}`}`;
    });
    expect(notes()).toEqual(["b"]);
  });

  it("goes on after a refused COMMIT, which stored nothing", async () => {
    const { sql, notes } = await connections();
    await sql`PRAGMA foreign_keys = ON`;
    await sql`CREATE TABLE child (parent TEXT REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)`;
    await sql`CREATE TABLE parent (id TEXT PRIMARY KEY)`;
    const refused = failed(sql.begin(async (tx) => {
      await tx`INSERT INTO note VALUES ('refused')`;
      await tx`INSERT INTO child VALUES ('missing')`;
      await Bun.sleep(10);
    }));
    await Bun.sleep(2);
    await sql`INSERT INTO note VALUES ('beside')`;
    expect(await refused).toContain("FOREIGN KEY constraint failed");
    await sql.begin(async (tx) => { await tx`INSERT INTO note VALUES ('next')`; });
    expect(notes()).toEqual(["beside", "next"]);
  });

  it("says what to do when a reader outside WAL mode makes SQLite refuse the COMMIT", async () => {
    const { sql, other, notes } = await connections();
    other.run("PRAGMA journal_mode = DELETE");
    other.run("BEGIN");
    expect(notes()).toEqual([]);
    const error: unknown = await sql.begin(async (tx) => { await tx`INSERT INTO note VALUES ('refused')`; })
      .then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(SqliteBusyError);
    expect((error as Error).message).toContain("begin it again");
    expect(isSqliteBusy((error as Error).cause)).toBe(true);
    other.run("COMMIT");
    await sql.begin(async (tx) => { await tx`INSERT INTO note VALUES ('next')`; });
    expect(notes()).toEqual(["next"]);
  });

  it("runs transactions one after another, each in full, whatever becomes of the others", async () => {
    const { sql, notes, opened } = await connections();
    const results = await Promise.all(Array.from({ length: 30 }, (_, index) => failed(sql.begin(async (tx) => {
      await tx`INSERT INTO note VALUES (${`${index}a`})`;
      await Bun.sleep(1);
      if (index % 3 === 0) throw new Error("rolled back");
      await tx`INSERT INTO note VALUES (${`${index}b`})`;
    }))));
    expect(results).toEqual(Array.from({ length: 30 }, (_, index) => index % 3 === 0 ? "rolled back" : "committed"));
    const stored = notes();
    expect(stored).toHaveLength(40);
    for (let at = 0; at < stored.length; at += 2) expect(stored[at + 1]).toBe(stored[at]?.replace("a", "b"));
    // The first one, up to eight at once, and one more for each of the ten that failed.
    expect(opened()).toBeLessThanOrEqual(19);
  });

  it("gives a transaction the settings of the connection for single statements", async () => {
    const { sql } = await connections();
    const settings = (): Promise<unknown[]> => sql.begin(async (tx) => [
      ...await tx`PRAGMA foreign_keys`.values(),
      ...await tx`PRAGMA synchronous`.values(),
    ]);
    await sql`PRAGMA synchronous = NORMAL`;
    expect(await settings()).toEqual([[0], [1]]);
    // A connection that is already open takes over what changes later.
    await sql`PRAGMA foreign_keys = ON`;
    expect(await settings()).toEqual([[1], [1]]);
    await sql.unsafe("PRAGMA foreign_keys = OFF; PRAGMA synchronous = FULL");
    expect(await settings()).toEqual([[0], [2]]);
  });

  it("closes every connection, also under an open transaction", async () => {
    const { sql, other, notes } = await connections();
    const transaction = failed(sql.begin(async (tx) => {
      await tx`INSERT INTO note VALUES ('cut off')`;
      await Bun.sleep(20);
      await tx`INSERT INTO note VALUES ('never')`;
    }));
    await Bun.sleep(5);
    await sql.close();
    other.run("INSERT INTO note VALUES ('the lock is free')");
    expect(await transaction).toBe("Connection closed");
    expect(await failed(sql.begin(async () => undefined))).toBe("Connection closed");
    expect(notes()).toEqual(["the lock is free"]);
  });

  it("waits for the transaction in an in-memory database, which has one connection", async () => {
    const sql = waitingSqlite(new SQL(":memory:", { adapter: "sqlite" }));
    cleanups.push(() => sql.close());
    await sql`CREATE TABLE note (text TEXT NOT NULL)`;
    const transaction = failed(sql.begin(async (tx) => {
      await tx`INSERT INTO note VALUES ('inside')`;
      await Bun.sleep(20);
      throw new Error("rolled back");
    }));
    const statements: Array<Promise<unknown>> = [];
    for (let turn = 0; turn < 20; turn += 1) {
      await null;
      statements.push(sql`INSERT INTO note VALUES (${`turn ${turn}`})`.execute());
    }
    await Promise.all([
      ...statements,
      sql`INSERT INTO note VALUES ('beside')`,
      sql.unsafe("INSERT INTO note VALUES ('one'); INSERT INTO note VALUES ('two')"),
      sql.begin(async (tx) => { await tx`INSERT INTO note VALUES ('next')`; }),
    ]);
    expect(await transaction).toBe("rolled back");
    const texts = (await sql`SELECT text FROM note`.values()).map(([text]: string[]) => text);
    expect(texts).toHaveLength(24);
    expect(texts).not.toContain("inside");
  });

  it("does not let a transaction in an in-memory database take in a statement that is running", async () => {
    const sql = waitingSqlite(new SQL(":memory:", { adapter: "sqlite" }));
    cleanups.push(() => sql.close());
    await sql`CREATE TABLE note (text TEXT NOT NULL)`;
    const gaps = 20;
    for (let gap = 0; gap < gaps; gap += 1) {
      const statement = sql`INSERT INTO note VALUES (${`gap ${gap}`})`.execute();
      for (let turn = 0; turn < gap; turn += 1) await null;
      await failed(sql.begin(async (tx) => {
        await tx`INSERT INTO note VALUES ('inside')`;
        throw new Error("rolled back");
      }));
      await statement;
    }
    expect([...await sql`SELECT count(*) FROM note`.values()]).toEqual([[gaps]]);
  });
});

describe("a busy timeout on a connection of the application", () => {
  it("is named once in the log when it stops the API during a transaction", async () => {
    const { sql, other } = await connections();
    const lines: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((line: string) => void lines.push(line));
    cleanups.push(() => warn.mockRestore());
    const meet = (timeout: number, takes: number): Promise<unknown> => sql.begin(async (tx) => {
      other.run(`PRAGMA busy_timeout = ${timeout}`);
      await tx`INSERT INTO note VALUES ('settings')`;
      expect(() => other.run("INSERT INTO note VALUES ('own')")).toThrow("database is locked");
      await Bun.sleep(takes);
    });

    // Long enough for a look at the thread, which runs.
    await meet(0, 600);
    expect(lines).toEqual([]);
    // The transaction ends before a timer has a turn.
    await meet(1_600, 0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("[database] The API stood still for more than 1 s while a transaction was open.");
    expect(lines[0]).toContain("PRAGMA busy_timeout");
    await meet(1_600, 0);
    expect(lines).toHaveLength(1);
  });
});
