import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";

import { createAppDataSource, createDataSourceOptions } from "../database/app-data-source";
import { Host } from "../hosts/host.entity";
import { CARRIED, OLDER_SESSIONS, olderTrail } from "./carried-choices.fixture";
import { SessionAutomation } from "./session-automation.entity";
import { SessionAutomationChoice } from "./session-automation-choice.entity";

/** The desktop's schema step as a launch runs it, over a SQLite file. PostgreSQL: `integration/automation-default-postgres.spec.ts`. */
setDefaultTimeout(60_000);

const HOST = "00000000-0000-4000-8000-0000000000a1";
const ORG = "org-a";
let dir = "";
let url = "";

async function launch(): Promise<void> {
  const env = {
    PATH: process.env.PATH ?? "", HOME: dir, NODE_ENV: "development", DATABASE_PROVIDER: "sqlite", DATABASE_URL: url, CACHE_PROVIDER: "memory",
    OBJECT_STORAGE_PROVIDER: "local", LOCAL_STORAGE_PATH: join(dir, "files"), EVENTS_PROVIDER: "memory", JOBS_PROVIDER: "local",
    BETTER_AUTH_SECRET: "carried-choices-test-secret-of-thirty-two-characters", BETTER_AUTH_URL: "http://127.0.0.1:5002", CORS_ORIGIN: "http://127.0.0.1:5001", LOG_LEVEL: "error",
  };
  const child = Bun.spawn([process.execPath, "src/desktop-migrate.ts"], { cwd: join(__dirname, "../.."), env, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`The desktop's schema step ended with ${code}\n${out}\n${err}`);
}

async function withSource<T>(work: (source: DataSource) => Promise<T>): Promise<T> {
  const source = await createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: url })).initialize();
  try {
    return await work(source);
  } finally {
    await source.destroy();
  }
}

const choices = async (): Promise<Map<string, unknown>> =>
  new Map((await withSource((source) => source.getRepository(SessionAutomationChoice).find())).map((row) => [row.sessionKey, [row.enabled, row.enabledByKey, row.wakeOnNotes, row.wakeOnNotesByKey]]));

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pdmux-carried-"));
  url = `sqlite://${join(dir, "desktop.sqlite")}`;
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("[TC-PDAUTO-541] the desktop's upgrade keeps what was switched off before it", () => {
  it("[TC-PDAUTO-541] a fresh database has nothing to carry, and one of the older version keeps its offs and what it allowed", async () => {
    await launch();
    expect((await choices()).size).toBe(0);
    await withSource(async (source) => {
      // As 0.27.0 left the file: no table of choices, and no step done.
      await source.query(`DROP TABLE "session_automation_choices"`);
      await source.query("PRAGMA user_version = 0");
      await source.getRepository(Host).insert({ id: HOST, organizationId: ORG, label: "build-1" });
      for (const { backend, sessionKey, allowed } of OLDER_SESSIONS) {
        if (allowed) await source.getRepository(SessionAutomation).insert({ organizationId: ORG, hostId: HOST, backend, sessionKey, enabledById: "u1", enabledByName: "Pat", ...allowed });
      }
      for (const row of olderTrail(HOST, new Date("2026-12-01T00:00:00.000Z"))) {
        await source.query(
          `INSERT INTO "audit_logs" ("id", "action", "actorId", "actorName", "targetType", "targetId", "metadata", "createdAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [row.id, row.action, row.actorId, row.actorName, row.targetType, row.targetId, row.metadata && JSON.stringify(row.metadata), row.createdAt.toISOString()],
        );
      }
      // Text that is not JSON stops no launch.
      await source.query(`INSERT INTO "audit_logs" ("id", "action", "targetType", "targetId", "metadata", "createdAt") VALUES ('bad', 'note.wake.disable', 'host', ?, '{', '2026-12-02T00:00:00.000Z')`, [HOST]);
    });
    await launch();
    expect(await choices()).toEqual(new Map(CARRIED));
    const row = await withSource((source) => source.getRepository(SessionAutomationChoice).findOneByOrFail({ sessionKey: "$4" }));
    expect(row).toMatchObject({ hostId: HOST, backend: "tmux", organizationId: ORG, decidedById: "u1", decidedByName: "MCP" });
    expect(row.decidedAt.toISOString()).toMatch(/^2026-12-01T00:\d\d:00\.000Z$/);
  });

  it("[TC-PDAUTO-541] it runs once: a choice somebody changed or that ended since does not come back", async () => {
    await withSource(async (source) => {
      await source.getRepository(SessionAutomationChoice).update({ sessionKey: "$1" }, { enabled: true });
      await source.getRepository(SessionAutomationChoice).delete({ sessionKey: "$3" });
    });
    await launch();
    const after = await choices();
    expect([after.get("$1"), after.has("$3"), after.size]).toEqual([[true, false, null, null], false, CARRIED.size - 1]);
  });
});
