import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { SQL } from "bun";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource, type DataSourceOptions } from "typeorm";

import { carryChoices, carryOlderChoices } from "../src/automation/carried-choices";
import { addTrail, CARRIED, OLDER_SESSIONS, olderTrail, replacedInTurn } from "../src/automation/carried-choices.fixture";
import { AutomationSlot } from "../src/automation/automation-slot.entity";
import { AutomationSlots, leaseResource } from "../src/automation/automation-slots";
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
import { KeepSessionCreationTime1797401100000 } from "../src/migrations/1797401100000-KeepSessionCreationTime";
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
    // With the one that adds to the same table, in the order an upgrade runs them, or a way back.
    const both = [new AutomatedInputByDefault1797401000000(), new KeepSessionCreationTime1797401100000()];
    for (const migration of direction === "up" ? both : both.reverse()) await migration[direction](runner);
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
    await addTrail(db, olderTrail(other.id, new Date("2026-12-01T00:00:00.000Z")));
    // Everything else a server records, which the statements do not read.
    await db.query(`INSERT INTO "audit_logs" ("id", "action", "targetType", "targetId", "metadata", "createdAt")
      SELECT gen_random_uuid(), 'host.update', 'host', $1, '{"backend":"tmux","sessionKey":"$20"}', now() - n * interval '1 minute' FROM generate_series(1, 20000) AS n`, [other.id]);
    await db.query(`ANALYZE "audit_logs"`);
    await migrate("up");
    expect(await carried()).toEqual(new Map(CARRIED));
    expect(await db.getRepository(SessionAutomationChoice).findOneByOrFail({ hostId: other.id, sessionKey: "$4" })).toMatchObject({ organizationId: "org-carried", decidedById: "u1", decidedByName: "MCP" });

    // As the migration reads the trail, and as every start after it does.
    const statements: string[] = [];
    for (const read of [[], [{ value: "" }]]) await carryChoices({ query: async (sql) => (statements.push(sql), read), hasTable: async () => true }, "postgres", read.length > 0);
    const reading = statements.filter((sql) => sql.includes('"audit_logs"'));
    expect(reading).toHaveLength(6);
    for (const sql of reading) {
      const plan = ((await db.query(`EXPLAIN ${sql}`)) as { "QUERY PLAN": string }[]).map((row) => row["QUERY PLAN"]).join("\n");
      expect(plan).toContain("IDX_audit_logs_action_createdAt");
      expect(plan).not.toContain("Seq Scan on audit_logs");
    }
    await db.getRepository(Host).delete({ id: other.id });
  });

  it("[TC-PDAUTO-574] what the older server switches off between the migration and the start, or while it is back, stays off; also with two servers starting", async () => {
    const replaced = { id: randomUUID(), organizationId: "org-replaced", label: "build-3" };
    await db.getRepository(Host).insert(replaced);
    const marked = async (): Promise<number> => ((await db.query(`SELECT 1 FROM "app_setting" WHERE "key" = 'sessionChoicesCarriedUpTo'`)) as unknown[]).length;
    expect(await marked()).toBe(1);
    await migrate("down");
    // The next time up reads the trail from its beginning: what was read went with the table.
    expect(await marked()).toBe(0);
    const { left, expected } = await replacedInTurn(db, replaced, () => migrate("up"), async () => void (await Promise.all([carryOlderChoices(db), carryOlderChoices(db)])));
    expect(left).toEqual(expected);
    await db.getRepository(SessionAutomation).delete({ hostId: replaced.id });
    await db.getRepository(SessionAutomationChoice).delete({ hostId: replaced.id });
    await db.getRepository(Host).delete({ id: replaced.id });
  });

  it("[TC-PDAUTO-480] what is switched off after it is off for the older version too, and nothing more is on there", async () => {
    const session = (backend: "tmux" | "native", sessionKey: string) => ({ hostId: HOST.id, backend, sessionKey });
    expect((await readByOlder()).map(([key]) => key).sort()).toEqual(["$1", "$2", NATIVE].sort());
    await switches().choose(ORG, session("native", NATIVE), { enabled: false }, pat, null);
    await switches().choose(ORG, session("tmux", "$2"), { wakeOnNotes: false }, pat, null);
    await switches().choose(ORG, session("tmux", "$7"), { enabled: true, wakeOnNotes: true }, pat, null);
    // `$1` ended: the host reports the others.
    expect(await switches().forgetEndedTmux(HOST.id, new Map([["$2", null], ["$7", null]]), "read")).toBe(1);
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
      await switches().choose(ORG, session, { enabled: true }, pat, null);
      const [, on] = await Promise.allSettled([switches().choose(ORG, session, { enabled: false }, pat, null), switches().choose(ORG, session, { wakeOnNotes: round % 2 === 0 }, key, null)]);
      expect([round, on.status]).toEqual([round, "fulfilled"]);
      // Neither wrote over what the other had chosen.
      const row = await db.getRepository(SessionAutomationChoice).findOneByOrFail(session);
      expect([round, row.enabled, row.enabledByKey, row.wakeOnNotes, row.wakeOnNotesByKey]).toEqual([round, false, false, round % 2 === 0, true]);
      await expect(switches().choose(ORG, session, { enabled: true }, key, null)).rejects.toMatchObject({ code: "AUTOMATION_OFF_BY_PERSON" });
    }
    await db.getRepository(SessionAutomationChoice).delete(session);
  });

  it("[TC-PDAUTO-575] a report that proves no end takes the ons and leaves the offs", async () => {
    const only = { id: randomUUID(), organizationId: ORG, label: "build-4" };
    await db.getRepository(Host).insert(only);
    const on = (sessionKey: string) => ({ hostId: only.id, backend: "tmux", sessionKey }) as const;
    await switches().choose(ORG, on("$1"), { enabled: false }, pat, null);
    await switches().choose(ORG, on("$2"), { enabled: true, wakeOnNotes: false }, pat, null);
    await switches().choose(ORG, on("$3"), { enabled: true }, pat, null);
    expect(await switches().forgetEndedTmux(only.id, new Map(), null)).toBe(2);
    const rows = async () => (await db.getRepository(SessionAutomationChoice).find({ where: { hostId: only.id }, order: { sessionKey: "ASC" } })).map((row) => [row.sessionKey, row.enabled, row.wakeOnNotes]);
    expect(await rows()).toEqual([["$1", false, null], ["$2", null, false]]);
    expect(await switches().forgetEndedTmux(only.id, new Map(), null)).toBe(0);
    expect(await switches().forgetEndedTmux(only.id, new Map(), "read")).toBe(2);
    expect(await rows()).toEqual([]);
    await db.getRepository(Host).delete({ id: only.id });
  });

  it("[TC-PDAUTO-593] an off goes with the session tmux made at its time, and one from before the host said the time is given it", async () => {
    const only = { id: randomUUID(), organizationId: ORG, label: "build-5" };
    await db.getRepository(Host).insert(only);
    const on = (sessionKey: string) => ({ hostId: only.id, backend: "tmux", sessionKey }) as const;
    // Past 2038, which an integer column refuses.
    const made = 4_102_444_800;
    await switches().choose(ORG, on("$1"), { enabled: false }, pat, made);
    await switches().choose(ORG, on("$2"), { enabled: false }, pat, null);
    const rows = async () => (await db.getRepository(SessionAutomationChoice).find({ where: { hostId: only.id }, order: { sessionKey: "ASC" } })).map((row) => [row.sessionKey, row.enabled, row.sessionCreatedAt]);
    expect(await rows()).toEqual([["$1", false, made], ["$2", false, null]]);
    expect(await switches().forgetEndedTmux(only.id, new Map([["$1", made], ["$2", made]]), "read")).toBe(0);
    expect(await rows()).toEqual([["$1", false, made], ["$2", false, made]]);
    // The number of one is another session's now; of the other one nothing says that it ended.
    expect(await switches().forgetEndedTmux(only.id, new Map([["$1", made + 1]]), "long")).toBe(1);
    expect(await rows()).toEqual([["$2", false, made]]);
    // A person's off of the former session binds no key in the next one.
    await switches().choose(ORG, on("$2"), { enabled: true }, { ...pat, by: "key" }, made + 1);
    expect(await rows()).toEqual([["$2", true, made + 1]]);
    await db.getRepository(Host).delete({ id: only.id });
  });

  it("[TC-PDAUTO-598] a database the version before it already upgraded gets the creation times, with its leases and choices as they were", async () => {
    const only = { id: randomUUID(), organizationId: ORG, label: "build-6" };
    await db.getRepository(Host).insert(only);
    const migration = new KeepSessionCreationTime1797401100000();
    const runner = db.createQueryRunner();
    const columnsOf = async (): Promise<unknown[]> => runner.query(`SELECT table_name, data_type, is_nullable FROM information_schema.columns
      WHERE column_name = 'sessionCreatedAt' AND table_name IN ('automation_slots', 'session_automation_choices') ORDER BY table_name`);
    try {
      const added = [{ table_name: "automation_slots", data_type: "bigint", is_nullable: "YES" }, { table_name: "session_automation_choices", data_type: "bigint", is_nullable: "YES" }];
      expect(await columnsOf()).toEqual(added);
      await migration.down(runner);
      expect(await columnsOf()).toEqual([]);
      // As that version writes them, which knows no such column.
      const leaseId = randomUUID();
      await runner.query(`INSERT INTO "automation_slots" ("resource", "organizationId", "hostId", "kind", "holderId", "ownerId", "expiresAt") VALUES ($1, $2, $3, 'lease', $4, 'u1', now() + interval '1 hour')`, [leaseResource(only.id, "tmux", "$1"), ORG, only.id, leaseId]);
      await runner.query(`INSERT INTO "session_automation_choices" ("hostId", "backend", "sessionKey", "organizationId", "enabled", "decidedById", "decidedByName", "decidedAt") VALUES ($1, 'tmux', '$2', $2, false, 'u1', 'Pat', now())`, [only.id, ORG]);
      await migration.up(runner);
      expect(await columnsOf()).toEqual(added);
      const slots = new AutomationSlots(db, db.getRepository(AutomationSlot));
      const lease = (await slots.byHolder(leaseId, "lease"))!;
      const choice = await db.getRepository(SessionAutomationChoice).findOneByOrFail({ hostId: only.id, sessionKey: "$2" });
      expect([lease.ownerId, lease.sessionCreatedAt, choice.enabled, choice.sessionCreatedAt]).toEqual(["u1", null, false, null]);
      // Past 2038, and a number again when it is read, so that it equals what a host reports.
      const made = 4_102_444_800;
      await slots.learnSession(lease.id, made);
      await slots.learnSession(lease.id, made + 1);
      expect((await slots.byHolder(leaseId, "lease"))?.sessionCreatedAt).toBe(made);
    } finally {
      await runner.release();
      await db.getRepository(AutomationSlot).delete({ hostId: only.id });
      await db.getRepository(Host).delete({ id: only.id });
    }
  });

  it("[TC-PDAUTO-480] the choice and what it takes from the older version are stored together or not at all", async () => {
    const before = await readByOlder();
    const nameless = { ...pat, name: null as unknown as string };
    await expect(switches().choose(ORG, { hostId: HOST.id, backend: "tmux", sessionKey: "$2" }, { enabled: false }, nameless, null)).rejects.toThrow();
    expect([await readByOlder(), (await of("tmux", "$2")).enabled]).toEqual([before, true]);
  });
});
