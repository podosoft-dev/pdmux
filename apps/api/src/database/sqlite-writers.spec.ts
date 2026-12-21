import { Database as SqliteFile } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSourceOptions } from "typeorm";

import { UserLayout } from "../prefs/user-layout.entity";
import { createAppDataSource, createDataSourceOptions } from "./app-data-source";

/**
 * The desktop's API has several connections to one SQLite file, and SQLite lets one write at a time. What happens to the
 * others is measured in a process of its own (`testing/sqlite-writers.main.ts`), with the connections the API opens.
 */

const API = join(__dirname, "..", "..");
/**
 * ⚠ ABOVE WHAT A BUSY MACHINE TAKES, BELOW WHAT SLEEPING ON THE THREAD TAKES. On a quiet machine the longest pause was
 * 11 ms (2026-12-20), and 10 s before the waits were on a timer: two of SQLite's own, one after the other.
 */
const LONGEST_PAUSE_MS = 300;

interface Beside { found: { refused: string[]; kept: string[]; readMs: number }; longestPauseMs: number }
interface Found {
  typeorm: Beside;
  own: Beside;
  both: { found: { refused: string[]; counted: number; jobsRun: number; jobsNamed: number }; longestPauseMs: number };
  rounds: number;
}

let root: string;
let found: Found;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "pdmux-sqlite-writers-"));
  const child = Bun.spawn([process.execPath, "src/testing/sqlite-writers.main.ts"], {
    cwd: API,
    env: {
      PATH: process.env.PATH ?? "", HOME: root, NODE_ENV: "production",
      DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(root, "pdmux.sqlite")}`, JOBS_PROVIDER: "local",
      BETTER_AUTH_SECRET: "sqlite-writers-test-secret-of-32-characters", BETTER_AUTH_URL: "http://127.0.0.1:5002", CORS_ORIGIN: "http://127.0.0.1:5001",
    },
    stdout: "pipe", stderr: "pipe",
  });
  const [code, out, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`The writers ended with ${code}\n${out}\n${errors}`);
  found = JSON.parse(out) as Found;
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("writes that meet an open transaction on the desktop's database", () => {
  it("[TC-PDAUTO-550] are kept when a transaction of the product's own connection is taken back", () => {
    expect(found.typeorm.found.refused).toEqual([]);
    expect(found.typeorm.found.kept).toEqual(["insert product", "job product", "save product", "sql product"]);
  });

  it("[TC-PDAUTO-550] are kept when a transaction of the settings, jobs and notifications is taken back", () => {
    expect(found.own.found.refused).toEqual([]);
    expect(found.own.found.kept).toEqual(["insert settings", "job settings", "save settings", "sql settings"]);
  });

  it("[TC-PDAUTO-550] wait without stopping the server, and what only reads does not wait", () => {
    const { typeorm, own } = found;
    for (const one of [typeorm, own]) {
      expect(one.longestPauseMs).toBeLessThan(LONGEST_PAUSE_MS);
      expect(one.found.readMs).toBeLessThan(LONGEST_PAUSE_MS);
    }
  });
});

describe("two callers that each store what follows from what they read", () => {
  it("[TC-PDAUTO-550] lose nothing, and the server goes on meanwhile", () => {
    expect(found.both.found.refused).toEqual([]);
    expect(found.both.found.counted).toBe(2 * found.rounds);
    expect(found.both.longestPauseMs).toBeLessThan(LONGEST_PAUSE_MS);
  });

  it("[TC-PDAUTO-465] a job put in beside them is taken and runs once", () => {
    const { refused, jobsRun, jobsNamed } = found.both.found;
    expect(refused).toEqual([]);
    expect([jobsRun, jobsNamed]).toEqual([found.rounds, found.rounds]);
  });
});

describe("a database on a file system without SQLite's WAL mode", () => {
  it("[TC-PDAUTO-550] a transaction that ends while another connection reads is stored when that one is done", async () => {
    const file = join(root, "no-wal.sqlite");
    const options = createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${file}` });
    const source = createAppDataSource({ ...options, enableWAL: false } as DataSourceOptions);
    await source.initialize();
    const reader = new SqliteFile(file);
    try {
      expect(reader.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
      reader.run("BEGIN");
      reader.query(`SELECT count(*) FROM "sqlite_master"`).get();
      const done = Bun.sleep(100).then(() => reader.run("COMMIT"));
      await source.transaction((manager) => manager.getRepository(UserLayout).insert({ userId: "owner", name: "kept", isDefault: false, payload: {} }));
      await done;
      expect(await source.getRepository(UserLayout).count()).toBe(1);
    } finally {
      reader.close();
      await source.destroy();
    }
  });
});
