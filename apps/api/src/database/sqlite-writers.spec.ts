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
 *
 * One time over the limit says little: a machine that stops the whole process for a moment reads the same (327 ms in a
 * release run). A wait on the thread shows in every run, so each time counts with its smallest value over the runs.
 * Measured 2026-12-24: the process suspended for 350 ms at a time, 352 to 363 ms; one connection waiting 500 ms on the
 * thread, 1008 and about 510 ms in both runs.
 */
const LONGEST_PAUSE_MS = 300;
/** Runs at most while a time is not below the limit. */
const RUNS_AT_MOST = 3;

interface Beside { found: { refused: string[]; kept: string[]; readMs: number }; longestPauseMs: number }
interface Found {
  typeorm: Beside;
  own: Beside;
  both: { found: { refused: string[]; counted: number; jobsRun: number; jobsNamed: number }; longestPauseMs: number };
  rounds: number;
}

let root: string;
let runs: Found[];

/** The times of a run that a busy machine can raise. */
const TIMES = {
  typeormPause: (run: Found): number => run.typeorm.longestPauseMs,
  typeormRead: (run: Found): number => run.typeorm.found.readMs,
  ownPause: (run: Found): number => run.own.longestPauseMs,
  ownRead: (run: Found): number => run.own.found.readMs,
  bothPause: (run: Found): number => run.both.longestPauseMs,
};
const least = (time: (run: Found) => number): number => Math.min(...runs.map(time));

/** One run of the writers, in a process and with a database of its own. */
async function writers(): Promise<Found> {
  const home = mkdtempSync(join(root, "run-"));
  const child = Bun.spawn([process.execPath, "src/testing/sqlite-writers.main.ts"], {
    cwd: API,
    env: {
      PATH: process.env.PATH ?? "", HOME: home, NODE_ENV: "production",
      DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(home, "pdmux.sqlite")}`, JOBS_PROVIDER: "local",
      BETTER_AUTH_SECRET: "sqlite-writers-test-secret-of-32-characters", BETTER_AUTH_URL: "http://127.0.0.1:5002", CORS_ORIGIN: "http://127.0.0.1:5001",
    },
    stdout: "pipe", stderr: "pipe",
  });
  const [code, out, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`The writers ended with ${code}\n${out}\n${errors}`);
  return JSON.parse(out) as Found;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "pdmux-sqlite-writers-"));
  runs = [await writers()];
  while (runs.length < RUNS_AT_MOST && Object.values(TIMES).some((time) => least(time) >= LONGEST_PAUSE_MS)) runs.push(await writers());
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("writes that meet an open transaction on the desktop's database", () => {
  it("[TC-PDAUTO-550] are kept when a transaction of the product's own connection is taken back", () => {
    for (const { typeorm } of runs) {
      expect(typeorm.found.refused).toEqual([]);
      expect(typeorm.found.kept).toEqual(["insert product", "job product", "save product", "sql product"]);
    }
  });

  it("[TC-PDAUTO-550] are kept when a transaction of the settings, jobs and notifications is taken back", () => {
    for (const { own } of runs) {
      expect(own.found.refused).toEqual([]);
      expect(own.found.kept).toEqual(["insert settings", "job settings", "save settings", "sql settings"]);
    }
  });

  it("[TC-PDAUTO-550] wait without stopping the server, and what only reads does not wait", () => {
    for (const time of [TIMES.typeormPause, TIMES.typeormRead, TIMES.ownPause, TIMES.ownRead]) {
      expect(least(time)).toBeLessThan(LONGEST_PAUSE_MS);
    }
  });
});

describe("two callers that each store what follows from what they read", () => {
  it("[TC-PDAUTO-550] lose nothing, and the server goes on meanwhile", () => {
    for (const { both, rounds } of runs) {
      expect(both.found.refused).toEqual([]);
      expect(both.found.counted).toBe(2 * rounds);
    }
    expect(least(TIMES.bothPause)).toBeLessThan(LONGEST_PAUSE_MS);
  });

  it("[TC-PDAUTO-465] a job put in beside them is taken and runs once", () => {
    for (const { both, rounds } of runs) {
      const { refused, jobsRun, jobsNamed } = both.found;
      expect(refused).toEqual([]);
      expect([jobsRun, jobsNamed]).toEqual([rounds, rounds]);
    }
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
