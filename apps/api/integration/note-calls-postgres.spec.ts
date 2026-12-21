import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MuxSession } from "@pdmux/protocol";
import { DataSource, type DataSourceOptions } from "typeorm";

import { AutomationSlot } from "../src/automation/automation-slot.entity";
import { AutomationSlots } from "../src/automation/automation-slots";
import { SessionAutomationChoice } from "../src/automation/session-automation-choice.entity";
import { SessionAutomation } from "../src/automation/session-automation.entity";
import { SessionDispatch } from "../src/automation/session-dispatch.entity";
import { SessionDispatchService } from "../src/automation/session-dispatch.service";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { FLEET_SETTING_DEFAULTS } from "../src/fleet/fleet-settings";
import { Host } from "../src/hosts/host.entity";
import { WakeOnSessionNotes1797400900000 } from "../src/migrations/1797400900000-WakeOnSessionNotes";
import { NoteWaiting } from "../src/notes/note-waiting";
import { NoteWake, wakeId } from "../src/notes/note-wake";
import { SessionNote, SessionNoteMute } from "../src/notes/session-note.entity";

/**
 * What a waiting note sets off, on PostgreSQL and between two API processes: one notice and one wake for one note.
 * SQLite takes one statement after another, so it cannot show the race.
 * Run by `bun run test:migrations` against its own PostgreSQL; it makes a database of its own.
 */
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this fixture only through bun run test:migrations: it needs the gate's throwaway PostgreSQL");
}
setDefaultTimeout(120_000);

const ORG = "org-a";
const HOST = { id: randomUUID(), organizationId: ORG, label: "build-1" };
const NOW = Date.now();
const BEAT = { ...HOST, reportedAt: Math.floor(NOW / 1000), receivedAt: NOW };
/** One data source a process. */
const processes: DataSource[] = [];

beforeAll(async () => {
  const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
  const name = `pdmux_note_calls_${randomUUID().replaceAll("-", "")}`;
  const admin = new DataSource({ ...base, entities: [], migrations: [] } as DataSourceOptions);
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.destroy();
  const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, ".."), env: { ...process.env, POSTGRES_DB: name }, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
  for (let index = 0; index < 2; index += 1) processes.push(await createAppDataSource({ ...base, database: name } as DataSourceOptions).initialize());
  await first().getRepository(Host).insert(HOST);
});
afterAll(async () => {
  for (const db of processes) await db.destroy();
});

const first = (): DataSource => processes[0]!;
const sessions: MuxSession[] = [{ name: "w3", tmuxId: "$3", attached: 0, windows: 1, activity: { state: "idle", source: "hook", since: Math.floor(NOW / 1000) - 600 } }];

async function leave(): Promise<string> {
  const id = randomUUID();
  await first().getRepository(SessionNote).insert({
    id, organizationId: ORG, hostId: HOST.id, backend: "tmux", sessionKey: "$3", senderKind: "session", senderKey: "session:other", senderName: "api",
    kind: "text", text: "kept to itself", createdAt: new Date(NOW - 120_000), expiresAt: new Date(NOW + 3_600_000),
  });
  return id;
}

describe("[TC-PDCOORD-178] two processes tell one note once, on PostgreSQL", () => {
  it("[TC-PDCOORD-178] the process that marks the note sends the notice, and the other none", async () => {
    for (let round = 0; round < 20; round += 1) {
      const id = await leave();
      const told: string[] = [];
      const waiting = processes.map((db) => new NoteWaiting(db.getRepository(SessionNote), db.getRepository(SessionNoteMute),
        { emit: async (notice) => { told.push(notice.dedupeKey ?? ""); }, withdraw: () => undefined }, () => NOW));
      await Promise.all(waiting.map((service) => service.noteHeartbeat(BEAT, sessions)));
      expect([round, told]).toEqual([round, [`note.waiting:${id}`]]);
      await first().getRepository(SessionNote).delete({ id });
    }
  });
});

describe("[TC-PDCOORD-194] two processes wake a session once for one note, on PostgreSQL", () => {
  it("[TC-PDCOORD-194] they write one request between them, and neither reports a failure", async () => {
    await first().getRepository(SessionAutomationChoice).insert({ organizationId: ORG, hostId: HOST.id, backend: "tmux", sessionKey: "$3", enabled: true, wakeOnNotes: true, decidedById: "u1", decidedByName: "Pat", decidedAt: new Date(NOW) });
    for (let round = 0; round < 20; round += 1) {
      const id = await leave();
      const audited: string[] = [];
      const wakes = processes.map((db) => {
        const hosts = { get: (organizationId: string, hostId: string) => db.getRepository(Host).findOneByOrFail({ id: hostId, organizationId }), heartbeatReceivedAt: () => NOW };
        const dispatches = new SessionDispatchService(
          { dispatches: db.getRepository(SessionDispatch), choices: db.getRepository(SessionAutomationChoice), automations: db.getRepository(SessionAutomation) },
          new AutomationSlots(db, db.getRepository(AutomationSlot), () => NOW), hosts,
          { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: false }) },
          { isConnected: () => true, isReady: () => true, terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: true }), sendToHost: () => true },
          { enqueue: async () => undefined }, async () => true, () => NOW,
        );
        return new NoteWake(
          { notes: db.getRepository(SessionNote), mutes: db.getRepository(SessionNoteMute), dispatches: db.getRepository(SessionDispatch) },
          hosts, dispatches, async (entry) => { audited.push(entry.action); }, async () => ({ wake: 0, input: 0 }), () => NOW,
        );
      });
      await Promise.all(wakes.map((wake) => wake.noteHeartbeat(BEAT, sessions)));
      await Promise.all(wakes.map((wake) => wake.noteHeartbeat(BEAT, sessions)));
      const rows = await first().getRepository(SessionDispatch).find();
      expect([round, rows.map((row) => [row.id, row.via, row.status]), audited]).toEqual([round, [[wakeId(id), "note", "queued"]], ["note.wake"]]);
      await first().getRepository(SessionDispatch).delete({ id: wakeId(id) });
      await first().getRepository(SessionNote).delete({ id });
    }
  });
});

describe("[TC-PDCOORD-198] the switch's migration on PostgreSQL", () => {
  it("[TC-PDCOORD-198] goes down and up again: off for the sessions there are, and no note marked as told", async () => {
    const id = await leave();
    await first().getRepository(SessionAutomation).insert({ organizationId: ORG, hostId: HOST.id, backend: "tmux", sessionKey: "$4", enabledById: "u1", enabledByName: "Pat", wakeOnNotes: true });
    const columns = async () => ((await first().query(
      `SELECT column_name FROM information_schema.columns WHERE (table_name, column_name) IN (('session_notes', 'personToldAt'), ('session_automations', 'wakeOnNotes')) ORDER BY column_name`,
    )) as { column_name: string }[]).map((row) => row.column_name);
    expect(await columns()).toEqual(["personToldAt", "wakeOnNotes"]);
    const runner = first().createQueryRunner();
    try {
      await new WakeOnSessionNotes1797400900000().down(runner);
      expect(await columns()).toEqual([]);
      await new WakeOnSessionNotes1797400900000().up(runner);
    } finally {
      await runner.release();
    }
    expect(await columns()).toEqual(["personToldAt", "wakeOnNotes"]);
    expect((await first().getRepository(SessionNote).findOneByOrFail({ id })).personToldAt).toBeNull();
    expect((await first().getRepository(SessionAutomation).find()).map((row) => row.wakeOnNotes)).toEqual([false]);
  });
});
