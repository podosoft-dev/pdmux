import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";

import { createAppDataSource, createDataSourceOptions } from "../database/app-data-source";
import { Host } from "../hosts/host.entity";
import { carryOlderChoices } from "./carried-choices";
import { CARRIED, OLDER_SESSIONS, SwitchedInTurn, addTrail, olderTrail, replacedInTurn } from "./carried-choices.fixture";
import { SessionAutomation } from "./session-automation.entity";
import { SessionAutomationChoice } from "./session-automation-choice.entity";

/** What a start reads of the older version, over the SQLite file a desktop launch makes. PostgreSQL: `integration/automation-default-postgres.spec.ts`. */
setDefaultTimeout(60_000);

const API = join(__dirname, "../..");
const ORG = "org-a";
let dir = "";

const settings = (file: string): Record<string, string> => ({
  PATH: process.env.PATH ?? "", HOME: dir, NODE_ENV: "production", DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(dir, file)}`, CACHE_PROVIDER: "memory",
  OBJECT_STORAGE_PROVIDER: "local", LOCAL_STORAGE_PATH: join(dir, "files"), FILE_TRANSFER_DIR: join(dir, "transfers"), EVENTS_PROVIDER: "memory", JOBS_PROVIDER: "local",
  BETTER_AUTH_SECRET: "carried-choices-test-secret-of-thirty-two-characters", BETTER_AUTH_URL: "http://127.0.0.1:5002", CORS_ORIGIN: "http://127.0.0.1:5001", LOG_LEVEL: "error",
});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pdmux-carried-"));
  const child = Bun.spawn([process.execPath, "src/desktop-migrate.ts"], { cwd: API, env: settings("empty.sqlite"), stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`The desktop's schema step ended with ${code}\n${out}\n${err}`);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A file of its own with one host, as a launch left it. */
async function launched(): Promise<{ file: string; source: DataSource; host: { id: string; organizationId: string } }> {
  const file = `${randomUUID()}.sqlite`;
  await copyFile(join(dir, "empty.sqlite"), join(dir, file));
  const source = await createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(dir, file)}` })).initialize();
  const host = { id: randomUUID(), organizationId: ORG };
  await source.getRepository(Host).insert({ ...host, label: "build-1" });
  return { file, source, host };
}

const choices = async (source: DataSource): Promise<Map<string, unknown>> =>
  new Map((await source.getRepository(SessionAutomationChoice).find()).map((row) => [row.sessionKey, [row.enabled, row.enabledByKey, row.wakeOnNotes, row.wakeOnNotesByKey]]));

describe("[TC-PDAUTO-541] the upgrade keeps what was switched off before it", () => {
  it("[TC-PDAUTO-541] a fresh database has nothing to carry, and one of the older version keeps its offs and what it allowed", async () => {
    const { source, host } = await launched();
    await carryOlderChoices(source);
    expect((await choices(source)).size).toBe(0);
    for (const { backend, sessionKey, allowed } of OLDER_SESSIONS) {
      if (allowed) await source.getRepository(SessionAutomation).insert({ organizationId: ORG, hostId: host.id, backend, sessionKey, enabledById: "u1", enabledByName: "Pat", ...allowed });
    }
    await addTrail(source, olderTrail(host.id, new Date("2026-12-01T00:00:00.000Z")));
    // Text that is not JSON stops no start.
    await source.query(`INSERT INTO "audit_logs" ("id", "action", "targetType", "targetId", "metadata", "createdAt") VALUES ('bad', 'note.wake.disable', 'host', ?, '{', '2026-12-02T00:00:00.000Z')`, [host.id]);
    await carryOlderChoices(source);
    expect(await choices(source)).toEqual(new Map(CARRIED));
    const row = await source.getRepository(SessionAutomationChoice).findOneByOrFail({ sessionKey: "$4" });
    expect(row).toMatchObject({ hostId: host.id, backend: "tmux", organizationId: ORG, decidedById: "u1", decidedByName: "MCP" });
    expect(row.decidedAt.toISOString()).toMatch(/^2026-12-01T00:\d\d:00\.000Z$/);

    // What was read is not read twice: a choice somebody changed or that ended since does not come back.
    await source.getRepository(SessionAutomationChoice).update({ sessionKey: "$1" }, { enabled: true });
    await source.getRepository(SessionAutomationChoice).delete({ sessionKey: "$3" });
    await carryOlderChoices(source);
    const after = await choices(source);
    expect([after.get("$1"), after.has("$3"), after.size]).toEqual([[true, false, null, null], false, CARRIED.size - 1]);
    await source.destroy();
  });
});

describe("[TC-PDAUTO-574] what somebody switches off on the older server stays off on this one", () => {
  it("[TC-PDAUTO-574] between the migration and the start, and while a server is back on it; what this one changed is not read back", async () => {
    const { source, host } = await launched();
    const carry = (): Promise<void> => carryOlderChoices(source);
    const { left, expected } = await replacedInTurn(source, host, carry, carry);
    expect(left).toEqual(expected);
    await source.destroy();
  });

  it("[TC-PDAUTO-593] an off from the older server has no time of its session, also where the row it changes had one", async () => {
    const { source, host } = await launched();
    const { older } = new SwitchedInTurn(source, host, new Date("2026-12-10T00:00:00.000Z"));
    const rows = source.getRepository(SessionAutomationChoice);
    await rows.insert({ hostId: host.id, backend: "tmux", sessionKey: "$1", organizationId: ORG, enabled: true, sessionCreatedAt: 1_797_000_000, decidedById: "u1", decidedByName: "Pat", decidedAt: new Date("2026-12-10T00:00:00.000Z") });
    await older.close("$1");
    await older.close("$2");
    await carryOlderChoices(source);
    // With the time it had, the next report would take the off for an earlier session's, and open the one somebody closed.
    expect((await rows.find({ order: { sessionKey: "ASC" } })).map((row) => [row.sessionKey, row.enabled, row.sessionCreatedAt])).toEqual([["$1", false, null], ["$2", false, null]]);
    await source.destroy();
  });

  it("[TC-PDAUTO-574] one that fails leaves nothing half done, and the next one does it", async () => {
    const { source, host } = await launched();
    const { older } = new SwitchedInTurn(source, host, new Date("2026-12-10T00:00:00.000Z"));
    await older.allow("$1");
    await older.allow("$2");
    await older.close("$2");
    await source.query(`ALTER TABLE "app_setting" RENAME COLUMN "value" TO "hidden"`);
    await expect(carryOlderChoices(source)).rejects.toThrow();
    expect((await choices(source)).size).toBe(0);
    await source.query(`ALTER TABLE "app_setting" RENAME COLUMN "hidden" TO "value"`);
    await carryOlderChoices(source);
    expect(Object.fromEntries(await choices(source))).toEqual({ $1: [true, null, null, null], $2: [false, false, null, null] });
    await source.destroy();
  });

  it("[TC-PDAUTO-574] the server does it as it starts, before it answers anybody", async () => {
    const { file, source, host } = await launched();
    await carryOlderChoices(source);
    const { older } = new SwitchedInTurn(source, host, new Date("2026-12-10T00:00:00.000Z"));
    await older.close("$1");
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as { port: number };
        probe.close(() => resolve(free));
      });
    });
    const server = Bun.spawn([process.execPath, "src/main.ts"], { cwd: API, env: { ...settings(file), NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port) }, stdout: "pipe", stderr: "pipe" });
    const said = Promise.all([new Response(server.stdout).text(), new Response(server.stderr).text()]);
    let last = "nothing";
    try {
      let ready = false;
      for (const until = Date.now() + 30_000; !ready && server.exitCode === null && Date.now() < until; ) {
        ready = await fetch(`http://127.0.0.1:${port}/health/ready`, { signal: AbortSignal.timeout(2_000) }).then(async (answer) => {
          last = `${answer.status} ${await answer.text()}`;
          return answer.ok;
        }, (error: unknown) => (last = String(error), false));
        if (!ready) await Bun.sleep(50);
      }
      if (!ready) {
        server.kill();
        throw new Error(`Not ready (exit ${server.exitCode}), and it last answered ${last}\n${(await said).join("\n")}`);
      }
      expect(Object.fromEntries(await choices(source))).toEqual({ $1: [false, false, null, null] });
    } finally {
      server.kill();
      await server.exited;
      await source.destroy();
    }
  });
});
