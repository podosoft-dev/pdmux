import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MuxSession } from "@pdmux/protocol";
import { DataSource, type DataSourceOptions, type Logger } from "typeorm";

import type { AuthSession } from "../src/auth/auth.service";
import { sweepChatSeen } from "../src/chat/chat-retention";
import { ChatSeen } from "../src/chat/chat-seen.entity";
import { ChatService } from "../src/chat/chat.service";
import { Conversation } from "../src/conversations/conversation.entity";
import { ConversationService } from "../src/conversations/conversations.service";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { AccessService, accessDependencies } from "../src/fleet/access";
import { Host } from "../src/hosts/host.entity";
import { AddChatSeen1797402900000 } from "../src/migrations/1797402900000-AddChatSeen";

/**
 * What a person has seen, on PostgreSQL: microseconds against the browser's milliseconds, two writers at once, the
 * migration both ways, and the two statements of the unseen read over a month of kept notes.
 * Run by `bun run test:migrations` against its own PostgreSQL; it makes a database of its own.
 */
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this fixture only through bun run test:migrations: it needs the gate's throwaway PostgreSQL");
}
setDefaultTimeout(120_000);

const KEPT = 24_000;
const HOSTS = 24;
const ORG = "org-0";
const DAY = 24 * 60 * 60 * 1000;

let db: DataSource;
let hosts: { id: string; organizationId: string }[];
let service: ChatService;
const published: string[] = [];
const clock = { now: Date.now() };

const person = (id: string): AuthSession => ({ user: { id, role: "user" }, session: { activeOrganizationId: ORG } }) as unknown as AuthSession;
const report = (tmuxId: string, createdAt: number): MuxSession => ({ name: `w${tmuxId}`, tmuxId, attached: 0, windows: 1, createdAt } as unknown as MuxSession);

beforeAll(async () => {
  const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
  const name = `pdmux_chat_${randomUUID().replaceAll("-", "")}`;
  const admin = new DataSource({ ...base, entities: [], migrations: [] } as DataSourceOptions);
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.destroy();
  const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, ".."), env: { ...process.env, POSTGRES_DB: name }, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
  db = createAppDataSource({ ...base, database: name } as DataSourceOptions);
  await db.initialize();

  hosts = Array.from({ length: HOSTS }, (_, index) => ({ id: randomUUID(), organizationId: `org-${index % 4}` }));
  await db.getRepository(Host).insert(hosts.map((host, index) => ({ ...host, label: `build-${index}` })));
  const access = new AccessService(accessDependencies(db, () => undefined, async () => false));
  const conversations = new ConversationService(db, access, { isConnected: () => true, conversationAbility: () => true }, () => clock.now);
  service = new ChatService(db, conversations, async () => 30, { publishChatSeen: (userId) => published.push(userId) }, () => clock.now);
});
afterAll(async () => {
  await db?.destroy();
});

/** A note whose `createdAt` holds microseconds, as a column default writes it. */
async function micro(host: { id: string }, key: string, at: string): Promise<void> {
  await db.query(
    `INSERT INTO "session_notes" ("organizationId", "hostId", "backend", "sessionKey", "senderKind", "senderName", "kind", "text", "createdAt", "expiresAt")
     VALUES ($1, $2, 'tmux', $3, 'pdmux', 'pdmux', 'text', 'micro', $4::timestamptz, $4::timestamptz + interval '1 day')`,
    [ORG, host.id, key, at],
  );
}

const unseenKeys = async (id: string): Promise<[string, number, number][]> =>
  (await service.unseen(person(id))).sessions.map((row) => [row.sessionKey, row.notes, row.answers]);

describe("[TC-PDCOORD-283] the seen time on PostgreSQL", () => {
  it("[TC-PDCOORD-283] reads a time with microseconds as seen at its millisecond, for a note, an answer and since", async () => {
    const host = hosts[0]!;
    const base = new Date(clock.now - 3_600_000);
    base.setUTCMilliseconds(123);
    const iso = base.toISOString();
    const stored = `${iso.slice(0, -1)}456Z`;
    await db.query(`INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES ('precise', $1, $2, $2)`, [ORG, new Date(base.getTime() - DAY)]);
    await db.query(`INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES ('whole', $1, $2, $2)`, [ORG, base]);
    await micro(host, "$1", stored);
    const chat = randomUUID();
    await db.getRepository(Conversation).insert({
      id: chat, organizationId: ORG, hostId: host.id, backend: "tmux", sessionKey: "$1", sessionCreatedAt: 1, name: "w", provider: "claude",
      cliId: null, createdAt: base, updatedAt: base, disconnectedAt: base,
    });
    await db.query(`INSERT INTO "conversation_messages" ("id", "conversationId", "eventId", "role", "text", "createdAt") VALUES ($1, $2, 'e', 'assistant', 'a', $3::timestamptz)`, [randomUUID(), chat, stored]);
    expect((await unseenKeys("precise")).map(([, notes, answers]) => [notes, answers])).toEqual([[1, 0], [0, 1]]);
    expect(await unseenKeys("whole")).toEqual([]);
    const key = { hostId: host.id, backend: "tmux" as const, sessionKey: "$1" };
    await service.see(person("precise"), [], key, new Date(base.getTime() - 1));
    expect((await unseenKeys("precise")).length).toBe(2);
    await service.see(person("precise"), [], key, new Date(iso));
    await service.see(person("precise"), [], { chat }, new Date(iso));
    expect(await unseenKeys("precise")).toEqual([]);
  });

  it("[TC-PDCOORD-283] keeps the latest of two writers at once, for a session and for seen all, and one first look", async () => {
    const host = hosts[4]!;
    const key = { hostId: host.id, backend: "tmux" as const, sessionKey: "$2" };
    await micro(host, "$2", new Date(clock.now - 3000).toISOString());
    await Promise.all(Array.from({ length: 6 }, () => unseenKeys("first")));
    expect((await db.query(`SELECT * FROM "chat_seen_since" WHERE "userId" = 'first'`)).length).toBe(1);
    // Counting began before the times that are marked below.
    await unseenKeys("two");
    clock.now += 5_000;
    for (let round = 0; round < 10; round += 1) {
      const newest = new Date(clock.now - 1000 + round);
      const older = new Date(clock.now - 2000 + round);
      await Promise.all([service.see(person("two"), [], key, newest), service.see(person("two"), [], key, older), service.see(person("two"), [], key, older)]);
      await Promise.all([service.seeAll(person("two"), [], older), service.seeAll(person("two"), [], newest)]);
      expect((await db.getRepository(ChatSeen).findOneByOrFail({ userId: "two", ...key })).notesAt!.getTime()).toBe(newest.getTime());
      expect((await service.seeAll(person("two"), [], older)).since).toBe(newest.toISOString());
      expect(published.filter((id) => id === "two").length).toBeGreaterThan(round);
      clock.now += 100;
    }
  });
});

describe("[TC-PDCOORD-290] the tables on PostgreSQL", () => {
  it("[TC-PDCOORD-290] go and come back with the migration, a removed host takes its rows, and the cleanup runs", async () => {
    const runner = db.createQueryRunner();
    const migration = new AddChatSeen1797402900000();
    const tables = async (): Promise<string[]> => (await runner.query(`SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'chat_seen%' ORDER BY 1`) as { table_name: string }[]).map((row) => row.table_name);
    try {
      await migration.down(runner);
      expect(await tables()).toEqual([]);
      await migration.up(runner);
      expect(await tables()).toEqual(["chat_seen", "chat_seen_since"]);
    } finally {
      await runner.release();
    }
    const gone = randomUUID();
    await db.getRepository(Host).insert({ id: gone, organizationId: ORG, label: "gone" });
    await micro({ id: gone }, "$1", new Date(clock.now - 1000).toISOString());
    await service.see(person("cascade"), [], { hostId: gone, backend: "tmux", sessionKey: "$1" }, new Date(clock.now));
    await db.getRepository(Host).delete({ id: gone });
    expect(await db.getRepository(ChatSeen).countBy({ userId: "cascade" })).toBe(0);
    const key = { hostId: hosts[0]!.id, backend: "tmux" as const, sessionKey: "$3" };
    await micro(hosts[0]!, "$3", new Date(clock.now - 1000).toISOString());
    await service.see(person("old"), [], key, new Date(clock.now - 400 * DAY));
    await service.see(person("covered"), [], key, new Date(clock.now - 100));
    await service.seeAll(person("covered"), [], new Date(clock.now));
    // The cleanup removes the rows of accounts that are not there: this one is.
    await db.query(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('kept', 'kept', 'kept@example.com', false, now(), now())`);
    await unseenKeys("kept");
    clock.now += 1_000;
    await service.see(person("kept"), [], key, new Date(clock.now - 100));
    await sweepChatSeen(db, clock.now);
    expect((await db.getRepository(ChatSeen).find({ select: { userId: true } })).map((row) => row.userId).filter((id) => ["old", "covered", "kept"].includes(id))).toEqual(["kept"]);
  });
});

describe("[TC-PDCOORD-280] the unseen read over a month of kept notes, on PostgreSQL", () => {
  it("[TC-PDCOORD-280] counts 24,000 kept notes and reads the whole list, and says what each statement took", async () => {
    await db.query(`DELETE FROM "session_notes"`);
    await db.query(`DELETE FROM "conversations"`);
    // As `session-notes-postgres.spec.ts`: every host's sessions $0 to $99 wrote to the next host's, the last five still run.
    await db.query(
      `INSERT INTO "session_notes" ("organizationId", "hostId", "backend", "sessionKey", "sessionName", "sessionEndedAt", "senderKind", "senderKey", "senderName", "senderSessionName", "senderEndedAt", "kind", "text", "createdAt", "expiresAt")
       SELECT h.org, h.id::uuid, 'tmux', '$' || k, 'w' || k, CASE WHEN k < 95 THEN $3::timestamptz - make_interval(mins => n) END,
         'session', 'session:' || f.id || '/tmux/$' || k, 'w (build)', 'w', CASE WHEN k < 95 THEN $3::timestamptz - make_interval(mins => n) END,
         'text', 'kept ' || n, $3::timestamptz - make_interval(mins => n), $3::timestamptz - make_interval(mins => n - 1)
       FROM generate_series(2, $4::int + 1) n
       CROSS JOIN LATERAL (SELECT n / ${HOSTS} % 100 AS k) AS key
       JOIN unnest($1::text[], $2::text[]) WITH ORDINALITY AS h(id, org, place) ON h.place = n % ${HOSTS} + 1
       JOIN unnest($1::text[]) WITH ORDINALITY AS f(id, place) ON f.place = (n + 4) % ${HOSTS} + 1`,
      [hosts.map((host) => host.id), hosts.map((host) => host.organizationId), new Date(clock.now), KEPT],
    );
    // 24 chats of the reader's organization with 500 messages each, half answers.
    const chats = hosts.filter((host) => host.organizationId === ORG).flatMap((host) => Array.from({ length: 4 }, (_, index) => ({ id: randomUUID(), host, key: `$${95 + index}` })));
    for (const chat of chats) {
      await db.getRepository(Host).update({ id: chat.host.id }, { lastHeartbeat: { ts: Math.floor(clock.now / 1000), sessions: [95, 96, 97, 98].map((k) => report(`$${k}`, k)) } as never });
      await db.getRepository(Conversation).insert({
        id: chat.id, organizationId: ORG, hostId: chat.host.id, backend: "tmux", sessionKey: chat.key, sessionCreatedAt: Number(chat.key.slice(1)), name: "w",
        provider: "claude", cliId: null, createdAt: new Date(clock.now - DAY), updatedAt: new Date(clock.now), disconnectedAt: null,
      });
      await db.query(
        `INSERT INTO "conversation_messages" ("id", "conversationId", "eventId", "role", "text", "createdAt")
         SELECT gen_random_uuid(), $1, 'e' || n, CASE WHEN n % 2 = 0 THEN 'assistant' ELSE 'user' END, repeat('words ', 100) || n, $2::timestamptz - make_interval(secs => n * 60)
         FROM generate_series(1, 500) n`, [chat.id, new Date(clock.now)],
      );
    }
    for (const table of ["session_notes", "hosts", "conversations", "conversation_messages"]) await db.query(`ANALYZE "${table}"`);
    // Everything kept is unseen: the most these statements can be asked to count.
    await db.query(`INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES ('all', $1, $2, $2)`, [ORG, new Date(clock.now - 40 * DAY)]);

    const sent: { sql: string; parameters: unknown[] }[] = [];
    const quiet = (): void => undefined;
    const logger: Logger = {
      logQuery: (sql, parameters) => { if (sql.includes("chat_seen\" seen") && sql.includes('"place" = 1')) sent.push({ sql, parameters: parameters ?? [] }); },
      logQueryError: quiet, logQuerySlow: quiet, logSchemaBuild: quiet, logMigration: quiet, log: quiet,
    };
    const before = db.logger;
    db.logger = logger;
    let answer: Awaited<ReturnType<ChatService["unseen"]>>;
    const times: number[] = [];
    try {
      answer = await service.unseen(person("all"));
    } finally {
      db.logger = before;
    }
    expect(sent).toHaveLength(2);
    expect(answer.sessions.reduce((total, row) => total + row.answers, 0)).toBe(chats.length * 250);
    for (const { sql, parameters } of sent) {
      const [plan] = (await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, parameters)) as { "QUERY PLAN": { "Execution Time": number; "Planning Time": number }[] }[];
      const measured = plan!["QUERY PLAN"][0]!;
      times.push(measured["Execution Time"]);
      console.log(`unseen statement ${sql.includes("conversation_messages") ? "answers" : "notes"}: execution ${measured["Execution Time"].toFixed(1)} ms, planning ${measured["Planning Time"].toFixed(1)} ms`);
    }
    // A change notice reads these: far below a second each with everything unseen.
    for (const time of times) expect(time).toBeLessThan(1_000);
    for (let index = 0; index < 3; index += 1) {
      const started = performance.now();
      await service.unseen(person("all"));
      console.log(`unseen read ${index}: ${(performance.now() - started).toFixed(0)} ms, ${answer.sessions.length} rows`);
    }

    // With nothing but the last minutes unseen, both statements go by the time, not through every message.
    await db.query(`INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES ('recent', $1, $2, $2)`, [ORG, new Date(clock.now - 120_000)]);
    sent.length = 0;
    db.logger = logger;
    try {
      await service.unseen(person("recent"));
    } finally {
      db.logger = before;
    }
    const answers = sent.find(({ sql }) => sql.includes("conversation_messages"))!;
    const planned = await db.query(`EXPLAIN ${answers.sql}`, answers.parameters) as { "QUERY PLAN": string }[];
    const text = planned.map((row) => row["QUERY PLAN"]).join("\n");
    console.log(text);
    expect(text).toMatch(/IDX_conversation_messages_time|Index Cond: .*createdAt/);
  });

  it("[TC-PDCOORD-294] runs the list, its search, its pages and the ended chats' join on PostgreSQL", async () => {
    const host = hosts.find((one) => one.organizationId === ORG)!;
    const started = performance.now();
    const first = await service.sessions(person("all"));
    console.log(`sessions page: ${(performance.now() - started).toFixed(0)} ms`);
    expect(first.sessions).toHaveLength(40);
    const second = await service.sessions(person("all"), [], { cursor: first.next!, show: "notes" });
    expect(second.sessions.length).toBeGreaterThan(0);
    const found = await service.sessions(person("all"), [], { q: "words 499" });
    expect(found.sessions[0]!.found).toMatchObject({ kind: "prompt" });
    expect((await service.sessions(person("all"), [], { q: "kept 4320" })).sessions.length).toBeGreaterThan(0);
    // A chat of an ended session joins the row of its notes.
    const chat = randomUUID();
    const endedAt = new Date(clock.now - 1000);
    await db.query(`INSERT INTO "session_notes" ("organizationId", "hostId", "backend", "sessionKey", "sessionName", "sessionCreatedAt", "sessionEndedAt", "senderKind", "senderName", "kind", "text", "createdAt", "expiresAt")
      VALUES ($1, $2, 'tmux', '$500', 'old', 42, $3, 'pdmux', 'pdmux', 'text', 'old', $3::timestamptz - interval '1 minute', $3)`, [ORG, host.id, endedAt]);
    await db.getRepository(Conversation).insert({
      id: chat, organizationId: ORG, hostId: host.id, backend: "tmux", sessionKey: "$500", sessionCreatedAt: 42, name: "old", provider: "claude",
      cliId: null, createdAt: endedAt, updatedAt: endedAt, disconnectedAt: endedAt,
    });
    const listed = await service.sessions(person("all"), [], { q: "old", show: "ai" });
    expect(listed.sessions).toMatchObject([{ name: "old", ended: true, endedAt: endedAt.toISOString(), conversations: [{ id: chat }] }]);
  });
});

describe("[TC-PDCOORD-309] many chats and odd messages on PostgreSQL", () => {
  /** An organization's host of its own, whose person counts from an hour ago. */
  async function apart(): Promise<{ who: AuthSession; org: string; hostId: string; at: Date }> {
    const org = `org-${randomUUID()}`;
    const hostId = randomUUID();
    await db.getRepository(Host).insert({ id: hostId, organizationId: org, label: "apart" });
    await db.query(`INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES ('apart', $1, $2, $2)`, [org, new Date(clock.now - 3_600_000)]);
    return { who: { user: { id: "apart", role: "user" }, session: { activeOrganizationId: org } } as unknown as AuthSession, org, hostId, at: new Date(clock.now - 1000) };
  }

  it("[TC-PDCOORD-309] reads 33,000 ended chats with something unseen, more than one statement can name", async () => {
    const { who, org, hostId, at } = await apart();
    await db.query(
      `WITH made AS (INSERT INTO "conversations" ("id", "organizationId", "hostId", "backend", "sessionKey", "sessionCreatedAt", "name", "provider", "createdAt", "updatedAt", "disconnectedAt")
         SELECT gen_random_uuid(), $1, $2, 'tmux', '$' || n, n, 'w' || n, 'claude', $3::timestamptz, $3::timestamptz, $3::timestamptz FROM generate_series(1, 33000) n RETURNING "id")
       INSERT INTO "conversation_messages" ("id", "conversationId", "eventId", "role", "text", "createdAt") SELECT gen_random_uuid(), "id", 'e', 'assistant', 'a', $3::timestamptz FROM made`,
      [org, hostId, at],
    );
    for (const table of ["conversations", "conversation_messages"]) await db.query(`ANALYZE "${table}"`);
    const started = performance.now();
    // With a host shared to the person every chat is asked for in two ways, so each id is sent twice.
    const given = await service.unseen(who, [hosts[1]!.id]);
    console.log(`unseen read with 33,000 ended chats: ${(performance.now() - started).toFixed(0)} ms`);
    expect([given.sessions.length, given.more]).toEqual([200, true]);
  });

  it("[TC-PDCOORD-309] begins a line after 900 blanks, and [TC-PDCOORD-287] gives an ended native session one row and one mark", async () => {
    const { who, org, hostId, at } = await apart();
    const key = { hostId, backend: "native" as const, sessionKey: randomUUID() };
    const endedAt = new Date(at.getTime() + 500);
    const chat = randomUUID();
    const blank = " \n\t\u00a0\u3000\ufeff".repeat(150);
    await db.query(`INSERT INTO "session_notes" ("organizationId", "hostId", "backend", "sessionKey", "sessionName", "sessionEndedAt", "senderKind", "senderName", "kind", "text", "createdAt", "expiresAt")
      VALUES ($1, $2, 'native', $3, 'builder', $4, 'pdmux', 'pdmux', 'text', $5, $6::timestamptz, $4)`, [org, hostId, key.sessionKey, endedAt, `${blank}the note`, new Date(at.getTime() - 1)]);
    await db.getRepository(Conversation).insert({
      id: chat, organizationId: org, ...key, sessionCreatedAt: 700, name: "builder", provider: "claude", cliId: null, createdAt: at, updatedAt: at, disconnectedAt: at,
    });
    await db.query(`INSERT INTO "conversation_messages" ("id", "conversationId", "eventId", "role", "text", "createdAt") VALUES ($1, $2, 'e', 'assistant', $3, $4)`, [randomUUID(), chat, `${blank}the answer`, at]);
    const { sessions } = await service.unseen(who);
    expect(sessions).toMatchObject([{ ended: true, endedAt: endedAt.toISOString(), notes: 1, answers: 1, last: { text: "the answer" } }]);
    expect((await service.sessions(who, [], { q: "the note" })).sessions).toMatchObject([{ found: { text: "the note" }, conversations: [{ id: chat }] }]);
    for (const name of [key, { ...key, endedAt }, { chat }]) {
      expect((await service.session(who, [], name)).session).toMatchObject({ endedAt: endedAt.toISOString(), notes: 1, answers: 1 });
    }
    await service.see(who, [], { chat }, new Date(clock.now));
    expect((await service.unseen(who)).sessions).toEqual([]);
    expect(await db.getRepository(ChatSeen).countBy(key)).toBe(1);
  });
});
