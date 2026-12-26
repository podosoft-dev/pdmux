import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MuxSession } from "@pdmux/protocol";
import { DataSource, type DataSourceOptions } from "typeorm";

import { AutomationSlot } from "../src/automation/automation-slot.entity";
import { AutomationSlots } from "../src/automation/automation-slots";
import { INLET_ROW, NOT_INLET_ROW, UNCLEARED_ROW } from "../src/automation/inlet";
import { SessionAutomationChoice } from "../src/automation/session-automation-choice.entity";
import { SessionAutomation } from "../src/automation/session-automation.entity";
import { SessionDispatch } from "../src/automation/session-dispatch.entity";
import { SessionDispatchService } from "../src/automation/session-dispatch.service";
import type { AuthSession } from "../src/auth/auth.service";
import { reserve } from "../src/conversations/actions";
import { ConversationRequest } from "../src/conversations/conversation-request.entity";
import { Conversation, ConversationMessage } from "../src/conversations/conversation.entity";
import { ConversationService } from "../src/conversations/conversations.service";
import { connectOutgoing, expireOutgoing, type ConversationOutgoing } from "../src/conversations/outgoing";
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

/** Two server processes with a chat of `$3`, judged by the real `ConversationOutgoing.look`. */
async function chatProcesses(cliId: string | null = null) {
  const frames: { id: string; expected: string | undefined }[] = [];
  const session: MuxSession = { ...sessions[0]!, createdAt: 123, activity: { ...sessions[0]!.activity!, program: "claude", profile: "claude", takesPrompts: true } };
  await first().getRepository(Host).update({ id: HOST.id }, { lastHeartbeat: { ts: Math.floor(NOW / 1000), sessions: [session] } as never });
  const chat = randomUUID();
  await first().getRepository(Conversation).insert({
    id: chat, organizationId: ORG, hostId: HOST.id, backend: "tmux", sessionKey: "$3", provider: "claude", name: "w3", sessionCreatedAt: 123, cliId, createdAt: new Date(NOW), updatedAt: new Date(NOW), disconnectedAt: null,
  });
  const made = processes.map((db) => {
    const hosts = { get: (organizationId: string, hostId: string) => db.getRepository(Host).findOneByOrFail({ id: hostId, organizationId }), heartbeatReceivedAt: () => NOW };
    const dispatch = new SessionDispatchService(
      { dispatches: db.getRepository(SessionDispatch), choices: db.getRepository(SessionAutomationChoice), automations: db.getRepository(SessionAutomation) },
      new AutomationSlots(db, db.getRepository(AutomationSlot), () => NOW), hosts,
      { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: false }) },
      {
        isConnected: () => true, isReady: () => true, terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: true }),
        sendToHost: (_host, frame) => { if (frame.type === "dispatch") frames.push({ id: frame.dispatch.commandId, expected: frame.dispatch.expectedCliId }); return true; },
      },
      { enqueue: async () => undefined }, async () => true, () => NOW,
    );
    const registry = { isConnected: () => true, connectedSince: () => NOW - 1_000, conversationAbility: () => true };
    const access = { session: async () => ({ homeScope: ORG }), ownScope: async () => false } as unknown as ConstructorParameters<typeof ConversationService>[1];
    const chats = new ConversationService(db, access, registry, () => NOW);
    const outgoing: ConversationOutgoing = connectOutgoing({ db, registry, hosts, dispatches: dispatch, standing: async () => true, grants: async () => true, now: () => NOW }, chats);
    return { dispatch, chats, outgoing };
  });
  let stamp = NOW - 60_000;
  const write = async (text: string, along?: Parameters<SessionDispatchService["submit"]>[1], on = made[0]!): Promise<string> => {
    const { id } = await on.dispatch.submit({
      organizationId: ORG, hostId: HOST.id, target: { backend: "tmux", sessionKey: "$3" }, action: "send", leaseId: null,
      request: { text, submit: true, inlet: true, as: { scope: ORG }, conversationGuard: { id: chat } }, caller: { id: "u1", name: "Pat", via: "web" },
    }, along);
    // The order of the messages is their time, and the clock stands still here.
    await first().getRepository(SessionDispatch).update({ id }, { createdAt: new Date(stamp += 1) });
    return id;
  };
  const row = (id: string): Promise<SessionDispatch> => first().getRepository(SessionDispatch).findOneByOrFail({ id });
  const over = async (): Promise<void> => {
    for (const { dispatch } of made) dispatch.stop();
    await first().getRepository(SessionDispatch).createQueryBuilder().delete().execute();
    await first().getRepository(AutomationSlot).createQueryBuilder().delete().execute();
    await first().getRepository(Conversation).delete({ id: chat });
  };
  return { frames, chat, on: made as [typeof made[number], typeof made[number]], write, row, over };
}
const pat = { user: { id: "u1", role: "user" }, session: { activeOrganizationId: ORG } } as unknown as AuthSession;

describe("[TC-PDCOORD-345] two processes and one chat message, on PostgreSQL", () => {
  it("[TC-PDCOORD-345] hand it over once, and the reads that tell such rows from the others hold there too", async () => {
    const rows = first().getRepository(SessionDispatch);
    for (let round = 0; round < 10; round += 1) {
      const c = await chatProcesses();
      const id = await c.write("hello");
      expect([await rows.countBy({ request: INLET_ROW }), await rows.countBy({ request: UNCLEARED_ROW }), await rows.countBy({ request: NOT_INLET_ROW })]).toEqual([1, 1, 0]);
      await Promise.all(c.on.map(({ dispatch }) => dispatch.run({ id })));
      expect([round, c.frames.map((frame) => frame.id)]).toEqual([round, [id]]);
      for (const { dispatch } of c.on) await dispatch.settle(HOST.id, { commandId: id, code: "ok", message: "", lines: [] });
      expect(await c.row(id)).toMatchObject({ status: "done", request: { text: "hello" } });
      await rows.update({ id }, { finishedAt: new Date(NOW - 7_200_000) });
      await expireOutgoing(first(), NOW);
      expect([await rows.countBy({ request: UNCLEARED_ROW }), await rows.countBy({ request: INLET_ROW })]).toEqual([0, 1]);
      await c.over();
    }
  });

  it("[TC-PDCOORD-345] a message is taken back or handed over, never both, and never waits without its words", async () => {
    const said = new Set<string>();
    for (let round = 0; round < 30; round += 1) {
      const c = await chatProcesses();
      const id = await c.write("hello");
      const [a, b] = c.on;
      const [removed] = await Promise.all([
        b.chats.removeOutgoing(pat, c.chat, id, round % 2 ? "waiting" : undefined).then(() => "removed", (error: { code?: string }) => error.code ?? "unknown"),
        a.dispatch.run({ id }).then(() => (c.frames.length ? a.dispatch.settle(HOST.id, { commandId: id, code: "INLET_LATER", message: "", lines: [] }) : undefined)),
      ]);
      const row = await c.row(id);
      said.add(removed);
      if (removed === "removed") expect([round, row.status, row.code, row.request?.text, row.request?.cleared]).toEqual([round, "expired", "TAKEN_BACK", undefined, true]);
      else expect([round, removed, row.status, row.request?.text]).toEqual([round, "OUTGOING_SENDING", "queued", "hello"]);
      c.frames.length = 0;
      await b.dispatch.run({ id });
      expect([round, c.frames.length]).toEqual([round, removed === "removed" ? 0 : 1]);
      await c.over();
    }
    expect(said.has("removed")).toBe(true);
  });

  it("[TC-PDCOORD-345] the record and the answer at the same moment: said once, whichever is first", async () => {
    for (let round = 0; round < 30; round += 1) {
      const c = await chatProcesses();
      const id = await c.write("hello");
      const [a, b] = c.on;
      await a.dispatch.run({ id });
      const code = round % 2 ? "ok" : "INLET_LATER";
      await Promise.all([
        processes[1]!.transaction((manager) => b.outgoing.recorded(manager, { id: c.chat }, "hello", randomUUID())),
        a.dispatch.settle(HOST.id, { commandId: id, code, message: "", lines: [] }),
      ]);
      const row = await c.row(id);
      if (code === "ok") expect([round, row.status, row.request?.cleared, row.request?.text]).toEqual([round, "done", true, undefined]);
      else expect([round, row.status, row.request?.cleared, row.request?.text]).toEqual([round, "queued", undefined, "hello"]);
      await c.over();
    }
  });

  it("[TC-PDCOORD-345] goes into the conversation the chat has by then", async () => {
    const c = await chatProcesses();
    const id = await c.write("hello");
    await first().getRepository(Conversation).update({ id: c.chat }, { cliId: "cli-1" });
    await c.on[1].dispatch.run({ id });
    expect(c.frames).toEqual([{ id, expected: "cli-1" }]);
    await c.over();
  });

  it("[TC-PDCOORD-345] a later message does not overtake one that comes back at the same moment", async () => {
    for (let round = 0; round < 30; round += 1) {
      const c = await chatProcesses();
      const [one, two] = [await c.write("one"), await c.write("two")];
      const [a, b] = c.on;
      await a.dispatch.run({ id: one });
      await Promise.all([a.dispatch.settle(HOST.id, { commandId: one, code: "INLET_LATER", message: "", lines: [] }), b.dispatch.run({ id: two })]);
      expect([round, (await c.row(one)).status, c.frames.map((frame) => frame.id)]).toEqual([round, "queued", [one]]);
      await c.over();
    }
  });

  it("[TC-PDCOORD-345] the number of a send and its row are both there or neither, also of two at one moment", async () => {
    const requests = first().getRepository(ConversationRequest);
    for (let round = 0; round < 10; round += 1) {
      const c = await chatProcesses();
      const key = randomUUID();
      const along = (manager: { getRepository: DataSource["getRepository"] }) => reserve(manager.getRepository(ConversationRequest), key);
      const both = await Promise.allSettled([c.write("a", along, c.on[0]), c.write("b", along, c.on[1])]);
      expect([round, both.map(({ status }) => status).sort()]).toEqual([round, ["fulfilled", "rejected"]]);
      expect([await requests.countBy({ key }), await first().getRepository(SessionDispatch).count()]).toEqual([1, 1]);
      await c.over();
    }
  });

  it("[TC-PDCOORD-344] a chat read while a message moves into the record has it once, and the list counts as the detail does", async () => {
    for (const early of [true, false]) {
      const c = await chatProcesses("cli-1");
      const id = await c.write("hello");
      await c.on[0].dispatch.run({ id });
      await c.on[0].dispatch.settle(HOST.id, { commandId: id, code: "ok", message: "", lines: [] });
      await c.write("later");
      const [reader, writer] = c.on;
      const list = reader.outgoing.list.bind(reader.outgoing);
      reader.outgoing.list = async (...given) => {
        const before = early ? null : await list(...given);
        // All of it is stored between the two reads.
        await processes[1]!.transaction(async (manager) => {
          const said = randomUUID();
          await manager.getRepository(ConversationMessage).insert({ id: said, conversationId: c.chat, eventId: randomUUID(), role: "user", text: "hello", createdAt: new Date(NOW) });
          await writer.outgoing.recorded(manager, { id: c.chat }, "hello", said);
        });
        return before ?? list(...given);
      };
      const read = await reader.chats.detail(pat, c.chat);
      const texts = [...read.messages, ...read.outgoing].map(({ text }) => text);
      expect([early, texts.sort()]).toEqual([early, ["hello", "later"]]);
      const { conversations } = await writer.chats.list(pat);
      expect([conversations.map(({ undelivered }) => undelivered), read.conversation.undelivered]).toEqual([[1], 1]);
      expect((await writer.chats.detail(pat, c.chat)).outgoing.map(({ text }) => text)).toEqual(["later"]);
      await c.over();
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
