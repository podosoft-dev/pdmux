import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { SQL } from "bun";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource, type DataSourceOptions } from "typeorm";

import { carryChoices } from "../src/automation/carried-choices";
import { CARRIED, OLDER_SESSIONS, olderTrail } from "../src/automation/carried-choices.fixture";
import { SessionAutomationChoice } from "../src/automation/session-automation-choice.entity";
import { SessionAutomation } from "../src/automation/session-automation.entity";
import { SessionSwitches, type SwitchCaller, type SwitchState } from "../src/automation/session-switches";
import { automationEnabledSince } from "../src/automation/automation-enabled";
import { configureAuthQueryDatabase } from "../src/auth/db";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { FleetSetting } from "../src/fleet/fleet-setting.entity";
import { FleetSettingsService } from "../src/fleet/fleet-settings.service";
import { FLEET_SETTING_DEFAULTS } from "../src/fleet/fleet-settings";
import { Host } from "../src/hosts/host.entity";
import { AutomatedInputByDefault1797401000000 } from "../src/migrations/1797401000000-AutomatedInputByDefault";
import { SessionNote } from "../src/notes/session-note.entity";

/**
 * The upgrade that puts automated input on by default, on PostgreSQL and over the rows the version before it left.
 * Run by `bun run test:migrations` against its own PostgreSQL; it makes a database of its own.
 */
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this fixture only through bun run test:migrations: it needs the gate's throwaway PostgreSQL");
}
setDefaultTimeout(120_000);

const ORG = "org-a";
const HOST = { id: randomUUID(), organizationId: ORG, label: "build-1" };
const NATIVE = randomUUID();
const pat: SwitchCaller = { id: "u1", name: "Pat", by: "person" };
let db: DataSource;

beforeAll(async () => {
  const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
  const name = `pdmux_auto_on_${randomUUID().replaceAll("-", "")}`;
  const admin = new DataSource({ ...base, entities: [], migrations: [] } as DataSourceOptions);
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.destroy();
  const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, ".."), env: { ...process.env, POSTGRES_DB: name }, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
  db = await createAppDataSource({ ...base, database: name } as DataSourceOptions).initialize();
  await db.getRepository(Host).insert(HOST);
});
afterAll(async () => {
  await db?.destroy();
});

async function migrate(direction: "up" | "down"): Promise<void> {
  const runner = db.createQueryRunner();
  try {
    await runner.startTransaction();
    await new AutomatedInputByDefault1797401000000()[direction](runner);
    await runner.commitTransaction();
  } finally {
    await runner.release();
  }
}

/** The columns PostgreSQL has, and those the entities read. */
async function columns(): Promise<string[]> {
  const rows = (await db.query(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
     WHERE table_name = 'session_automation_choices' OR (table_name = 'session_notes' AND column_name = 'wakesByDefault')
       OR (table_name = 'fleet_settings' AND column_name = 'changedAt')`,
  )) as { name: string }[];
  return rows.map((row) => row.name).sort();
}
const DECLARED = (): string[] => [...db.getMetadata(SessionAutomationChoice).columns.map((column) => `session_automation_choices.${column.databaseName}`), "session_notes.wakesByDefault", "fleet_settings.changedAt"].sort();

const switches = (): SessionSwitches =>
  new SessionSwitches(db.getRepository(SessionAutomationChoice), db.getRepository(SessionAutomation), { resolve: async () => FLEET_SETTING_DEFAULTS }, Date.now);
const of = (backend: "tmux" | "native", sessionKey: string): Promise<SwitchState> => switches().of(ORG, { hostId: HOST.id, backend, sessionKey });
/** What 0.27.0 takes as allowed: the rows that are there. */
const readByOlder = async (): Promise<[string, boolean][]> =>
  ((await db.query(`SELECT "sessionKey", "wakeOnNotes" FROM "session_automations" ORDER BY "sessionKey"`)) as { sessionKey: string; wakeOnNotes: boolean }[]).map((row) => [row.sessionKey, row.wakeOnNotes]);

describe("[TC-PDAUTO-480] the upgrade on PostgreSQL", () => {
  it("[TC-PDAUTO-480] leaves no migration pending, and the columns are the entities'", async () => {
    expect(await db.showMigrations()).toBe(false);
    expect(await columns()).toEqual(DECLARED());
  });

  it("[TC-PDAUTO-480][TC-PDCOORD-209] goes down and up again over the older version's rows: what was allowed is, and the notes that waited wake nobody", async () => {
    await migrate("down");
    expect(await columns()).toEqual([]);
    for (const [backend, sessionKey, wakeOnNotes] of [["tmux", "$1", false], ["tmux", "$2", true], ["native", NATIVE, false]] as const) {
      await db.getRepository(SessionAutomation).insert({ organizationId: ORG, hostId: HOST.id, backend, sessionKey, enabledById: pat.id, enabledByName: pat.name, wakeOnNotes });
    }
    const note = (id: string): unknown[] => [id, ORG, HOST.id, randomUUID()];
    const insert = `INSERT INTO "session_notes" ("id", "organizationId", "hostId", "backend", "sessionKey", "senderKind", "senderKey", "senderName", "kind", "text", "expiresAt")
      VALUES ($1, $2, $3, 'tmux', '$9', 'session', $4, 'api', 'text', 'kept to itself', now() + interval '1 hour')`;
    const waited = randomUUID();
    await db.query(insert, note(waited));
    const older = await readByOlder();

    for (let round = 0; round < 2; round += 1) {
      await migrate("up");
      expect([round, await columns()]).toEqual([round, DECLARED()]);
      expect(await readByOlder()).toEqual(older);
      expect(await of("tmux", "$1")).toEqual({ enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "organization" });
      expect(await of("tmux", "$2")).toEqual({ enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "session" });
      expect(await of("native", NATIVE)).toMatchObject({ enabled: true, enabledFrom: "session" });
      expect(await of("tmux", "$9")).toMatchObject({ enabled: true, enabledFrom: "organization" });
      expect(await db.getRepository(SessionAutomationChoice).findOneByOrFail({ sessionKey: "$1" })).toMatchObject({ organizationId: ORG, decidedById: pat.id, decidedByName: pat.name, wakeOnNotes: null });
      expect((await db.getRepository(SessionNote).findOneByOrFail({ id: waited })).wakesByDefault).toBe(false);
      // The program before this one still writes while it is being replaced, and does not know the column.
      const meanwhile = randomUUID();
      await db.query(insert, note(meanwhile));
      expect((await db.getRepository(SessionNote).findOneByOrFail({ id: meanwhile })).wakesByDefault).toBe(false);
      if (round === 0) await migrate("down");
    }
  });

  it("[TC-PDAUTO-541] what was switched off before it stays off, by the last change the audit trail has of each session", async () => {
    const other = { id: randomUUID(), organizationId: "org-carried", label: "build-2" };
    await db.getRepository(Host).insert(other);
    const add = async (rows: ReturnType<typeof olderTrail>): Promise<void> => {
      for (const row of rows) {
        await db.query(
          `INSERT INTO "audit_logs" ("id", "action", "actorId", "actorName", "targetType", "targetId", "metadata", "createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [row.id, row.action, row.actorId, row.actorName, row.targetType, row.targetId, row.metadata && JSON.stringify(row.metadata), row.createdAt],
        );
      }
    };
    const carried = async (): Promise<Map<string, unknown>> =>
      new Map((await db.getRepository(SessionAutomationChoice).findBy({ hostId: other.id })).map((row) => [row.sessionKey, [row.enabled, row.enabledByKey, row.wakeOnNotes, row.wakeOnNotesByKey]]));
    await migrate("down");
    // An empty trail carries nothing, and what was allowed is.
    await db.query(`DELETE FROM "audit_logs"`);
    await migrate("up");
    expect((await carried()).size).toBe(0);
    await migrate("down");
    for (const { backend, sessionKey, allowed } of OLDER_SESSIONS) {
      if (allowed) await db.getRepository(SessionAutomation).insert({ organizationId: other.organizationId, hostId: other.id, backend, sessionKey, enabledById: pat.id, enabledByName: pat.name, ...allowed });
    }
    await add(olderTrail(other.id, new Date("2026-12-01T00:00:00.000Z")));
    // Everything else a server records, which the statements do not read.
    await db.query(`INSERT INTO "audit_logs" ("id", "action", "targetType", "targetId", "metadata", "createdAt")
      SELECT gen_random_uuid(), 'host.update', 'host', $1, '{"backend":"tmux","sessionKey":"$20"}', now() - n * interval '1 minute' FROM generate_series(1, 20000) AS n`, [other.id]);
    await db.query(`ANALYZE "audit_logs"`);
    await migrate("up");
    expect(await carried()).toEqual(new Map(CARRIED));
    expect(await db.getRepository(SessionAutomationChoice).findOneByOrFail({ hostId: other.id, sessionKey: "$4" })).toMatchObject({ organizationId: "org-carried", decidedById: "u1", decidedByName: "MCP" });

    const statements: string[] = [];
    await carryChoices({ query: async (sql) => void statements.push(sql), hasTable: async () => true }, "postgres");
    for (const sql of statements.slice(1)) {
      const plan = ((await db.query(`EXPLAIN ${sql}`)) as { "QUERY PLAN": string }[]).map((row) => row["QUERY PLAN"]).join("\n");
      expect(plan).toContain("IDX_audit_logs_action_createdAt");
      expect(plan).not.toContain("Seq Scan on audit_logs");
    }
    await db.getRepository(Host).delete({ id: other.id });
  });

  it("[TC-PDAUTO-480] what is switched off after it is off for the older version too, and nothing more is on there", async () => {
    const session = (backend: "tmux" | "native", sessionKey: string) => ({ hostId: HOST.id, backend, sessionKey });
    expect((await readByOlder()).map(([key]) => key).sort()).toEqual(["$1", "$2", NATIVE].sort());
    await switches().choose(ORG, session("native", NATIVE), { enabled: false }, pat);
    await switches().choose(ORG, session("tmux", "$2"), { wakeOnNotes: false }, pat);
    await switches().choose(ORG, session("tmux", "$7"), { enabled: true, wakeOnNotes: true }, pat);
    // `$1` ended: the host reports the others.
    expect(await switches().forgetEndedTmux(HOST.id, new Set(["$2", "$7"]))).toBe(1);
    expect(await readByOlder()).toEqual([["$2", false]]);
    expect(await of("native", NATIVE)).toMatchObject({ enabled: false, enabledFrom: "session" });
    expect(await of("tmux", "$7")).toEqual({ enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "session" });
  });

  it("[TC-PDCOORD-213] since when a setting and the server's switch hold is stored with each, and a save that changes nothing leaves the setting's alone", async () => {
    let now = Date.parse("2026-12-19T08:00:00.000Z");
    const settings = new FleetSettingsService(db.getRepository(FleetSetting), () => now);
    const moments = async () => [...(await settings.changedAt(ORG))];
    await settings.update(ORG, { wakeOnNotesDefault: true });
    expect(await moments()).toEqual([]);
    await settings.update(ORG, { wakeOnNotesDefault: false });
    const changed = [["wakeOnNotesDefault", now]];
    expect(await moments()).toEqual(changed as [string, number][]);
    now += 60_000;
    await settings.update(ORG, { wakeOnNotesDefault: false });
    expect(await moments()).toEqual(changed as [string, number][]);

    const { host, port, username, password, database } = db.options as { host: string; port: number; username: string; password: string; database: string };
    const sql = new SQL({ adapter: "postgres", hostname: host, port, username, password, database, max: 1 });
    const previous = configureAuthQueryDatabase(sql);
    try {
      await db.query(`INSERT INTO "app_setting" ("key", "value") VALUES ('automationEnabled', 'false') ON CONFLICT ("key") DO UPDATE SET "value" = 'false'`);
      expect(await automationEnabledSince()).toBeNull();
      await db.query(`UPDATE "app_setting" SET "value" = 'true', "updatedAt" = CURRENT_TIMESTAMP WHERE "key" = 'automationEnabled'`);
      expect(Math.abs(((await automationEnabledSince()) ?? 0) - Date.now())).toBeLessThan(60_000);
    } finally {
      configureAuthQueryDatabase(previous);
      await sql.close();
    }
  });

  it("[TC-PDAUTO-542] two changes of one session at once: the key's on does not pass over the person's off", async () => {
    const session = { hostId: HOST.id, backend: "tmux", sessionKey: "$30" } as const;
    const key: SwitchCaller = { id: "k", name: "Key", by: "key" };
    for (let round = 0; round < 20; round += 1) {
      await switches().choose(ORG, session, { enabled: true }, pat);
      const [, on] = await Promise.allSettled([switches().choose(ORG, session, { enabled: false }, pat), switches().choose(ORG, session, { wakeOnNotes: round % 2 === 0 }, key)]);
      expect([round, on.status]).toEqual([round, "fulfilled"]);
      // Neither wrote over what the other had chosen.
      const row = await db.getRepository(SessionAutomationChoice).findOneByOrFail(session);
      expect([round, row.enabled, row.enabledByKey, row.wakeOnNotes, row.wakeOnNotesByKey]).toEqual([round, false, false, round % 2 === 0, true]);
      await expect(switches().choose(ORG, session, { enabled: true }, key)).rejects.toMatchObject({ code: "AUTOMATION_OFF_BY_PERSON" });
    }
    await db.getRepository(SessionAutomationChoice).delete(session);
  });

  it("[TC-PDAUTO-480] the choice and what it takes from the older version are stored together or not at all", async () => {
    const before = await readByOlder();
    const nameless = { ...pat, name: null as unknown as string };
    await expect(switches().choose(ORG, { hostId: HOST.id, backend: "tmux", sessionKey: "$2" }, { enabled: false }, nameless)).rejects.toThrow();
    expect([await readByOlder(), (await of("tmux", "$2")).enabled]).toEqual([before, true]);
  });
});
