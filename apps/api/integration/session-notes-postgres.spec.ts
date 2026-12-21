import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MuxSession } from "@pdmux/protocol";
import { DataSource, type DataSourceOptions, type Logger } from "typeorm";

import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { Host } from "../src/hosts/host.entity";
import { KeepNoteSessionTimes1797402100000 } from "../src/migrations/1797402100000-KeepNoteSessionTimes";
import { SessionNote, SessionNoteMute } from "../src/notes/session-note.entity";
import { SessionNotesService } from "../src/notes/session-notes.service";

/**
 * What a host's report and the minute's cleanup cost on a PostgreSQL table that has kept notes for a
 * month: the statements the service sends, run again under `EXPLAIN (ANALYZE)`.
 * Run by `bun run test:migrations` against its own PostgreSQL; it makes a database of its own.
 */
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this fixture only through bun run test:migrations: it needs the gate's throwaway PostgreSQL");
}
setDefaultTimeout(120_000);

const KEPT = 24_000;
const HOSTS = 24;
const DAY = 24 * 60 * 60 * 1000;

let db: DataSource;
let hosts: { id: string; organizationId: string }[];
const clock = { now: Date.now() };

beforeAll(async () => {
  const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
  const name = `pdmux_notes_${randomUUID().replaceAll("-", "")}`;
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
  // Every host's sessions $0 to $99 wrote to the next host's: the last five still run, and the others ended a while after.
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
  await db.query(`ANALYZE "session_notes"`);
  await db.query(`ANALYZE "hosts"`);
});
afterAll(async () => {
  await db?.destroy();
});

interface Sent {
  sql: string;
  parameters: unknown[];
}

/** The statements `work` sends about notes. */
async function sentBy(work: () => Promise<unknown>): Promise<Sent[]> {
  const sent: Sent[] = [];
  const quiet = (): void => undefined;
  const logger: Logger = {
    logQuery: (sql, parameters) => { if (sql.includes(`"session_notes"`)) sent.push({ sql, parameters: parameters ?? [] }); },
    logQueryError: quiet, logQuerySlow: quiet, logSchemaBuild: quiet, logMigration: quiet, log: quiet,
  };
  const before = db.logger;
  db.logger = logger;
  try {
    await work();
  } finally {
    db.logger = before;
  }
  return sent;
}

interface Plan {
  "Node Type": string;
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: Plan[];
}

/** How a statement read the notes, and how many of them, with nothing it wrote kept. */
async function readBy({ sql, parameters }: Sent): Promise<{ scans: string[]; rows: number }> {
  const runner = db.createQueryRunner();
  await runner.startTransaction();
  try {
    const [answer] = (await runner.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, parameters)) as { "QUERY PLAN": { Plan: Plan }[] }[];
    const scans: string[] = [];
    let rows = 0;
    const walk = (plan: Plan): void => {
      if (plan["Relation Name"] === "session_notes" && plan["Node Type"] !== "ModifyTable") {
        scans.push(plan["Node Type"]);
        rows += (plan["Actual Rows"] + (plan["Rows Removed by Filter"] ?? 0)) * plan["Actual Loops"];
      }
      for (const inner of plan.Plans ?? []) walk(inner);
    };
    walk(answer!["QUERY PLAN"][0]!.Plan);
    return { scans, rows };
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

function service(days = 30): SessionNotesService {
  return new SessionNotesService(
    db.getRepository(SessionNote), db.getRepository(SessionNoteMute),
    {
      get: (organizationId, id) => db.getRepository(Host).findOneByOrFail({ id, organizationId }),
      reported: (organizationId, label) => db.getRepository(Host).findBy({ organizationId, ...(label !== undefined ? { label } : {}) }),
    },
    { publishNotesChanged: () => undefined }, async () => days, () => clock.now,
  );
}
const report = (keys: number[]): MuxSession[] => keys.map((key) => ({ name: `w${key}`, tmuxId: `$${key}`, attached: 0, windows: 1 }));

describe("[TC-PDCOORD-146] a host's report and the minute's cleanup read few of the kept notes, on PostgreSQL", () => {
  /** Each statement reads this many notes at most: a report those of the host's running sessions, fifty at either end. */
  const REPORT = 250;
  /** The cleanup reads what is due, and for a host that moved the notes it received. */
  const CLEANUP = KEPT / HOSTS;
  async function readsFew(sent: Sent[], few: number): Promise<void> {
    for (const one of sent) {
      const { scans, rows } = await readBy(one);
      expect([one.sql, scans.includes("Seq Scan"), rows <= few ? "few" : rows]).toEqual([one.sql, false, "few"]);
    }
  }

  it("[TC-PDCOORD-146] the table holds a month of notes, in a collation a plain index gives no prefix in", async () => {
    const [{ count }] = (await db.query(`SELECT COUNT(*)::int AS "count" FROM "session_notes"`)) as [{ count: number }];
    const [{ collation }] = (await db.query(`SELECT datcollate AS "collation" FROM pg_database WHERE datname = current_database()`)) as [{ collation: string }];
    expect(count).toBe(KEPT);
    expect(["C", "POSIX"]).not.toContain(collation);
  });

  it("[TC-PDCOORD-146] a report that changes nothing, and one that ends a session", async () => {
    const host = hosts[5]!;
    const running = [95, 96, 97, 98, 99];
    const sent = [
      ...(await sentBy(() => service().noteHeartbeat(host.id, report(running)))),
      ...(await sentBy(() => service().noteHeartbeat(host.id, report(running.slice(1))))),
    ];
    expect(sent.filter(({ sql }) => sql.startsWith("UPDATE")).length).toBeGreaterThan(0);
    await readsFew(sent, REPORT);
    // One statement marked both ends of the one that ended.
    const ends = (await db.query(`SELECT DISTINCT "sessionEndedAt" AS "at" FROM "session_notes" WHERE "hostId" = $1 AND "sessionKey" = '$95' UNION SELECT DISTINCT "senderEndedAt" FROM "session_notes" WHERE "senderKey" = $2`, [host.id, `session:${host.id}/tmux/$95`])) as { at: Date }[];
    expect(ends.map(({ at }) => at.getTime())).toEqual([clock.now]);
  });

  it("[TC-PDCOORD-146] the cleanup, when nothing is due and when a day's notes are", async () => {
    const swept = service();
    const moved = hosts[7]!;
    await db.query(`UPDATE "session_notes" SET "organizationId" = 'org-moved' WHERE "id" IN (SELECT "id" FROM "session_notes" WHERE "hostId" = $1 LIMIT 3)`, [moved.id]);
    clock.now += 60_000;
    const sent = await sentBy(async () => expect(await swept.sweep()).toBe(3));
    // Twenty-four thousand minutes are 16.7 days: from here a few notes are past the thirty.
    clock.now += 30 * DAY - (KEPT - 100) * 60_000;
    let gone = 0;
    sent.push(...(await sentBy(async () => { gone = await swept.sweep(); })));
    expect(gone).toBeGreaterThan(50);
    expect(gone).toBeLessThan(250);
    expect(sent.length).toBeGreaterThan(10);
    await readsFew(sent, CLEANUP);
  });
});

describe("[TC-PDCOORD-214] tmux session creation times on PostgreSQL", () => {
  it("[TC-PDCOORD-214] keeps the earlier notes and mutes on upgrade and rollback", async () => {
    const runner = db.createQueryRunner();
    const migration = new KeepNoteSessionTimes1797402100000();
    const columns = async (): Promise<unknown[]> => runner.query(`SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_name IN ('session_notes', 'session_note_mutes') AND column_name IN ('sessionCreatedAt', 'senderSessionCreatedAt') ORDER BY table_name, column_name`);
    try {
      await runner.startTransaction();
      const host = hosts[0]!;
      const ref = { hostId: host.id, backend: "tmux" as const, sessionKey: "$802" };
      await runner.manager.getRepository(SessionNoteMute).insert({ ...ref, organizationId: host.organizationId });
      await migration.down(runner);
      expect(await columns()).toEqual([]);
      await migration.up(runner);
      expect(await columns()).toEqual([
        { table_name: "session_note_mutes", column_name: "sessionCreatedAt", data_type: "bigint", is_nullable: "YES" },
        { table_name: "session_notes", column_name: "senderSessionCreatedAt", data_type: "bigint", is_nullable: "YES" },
        { table_name: "session_notes", column_name: "sessionCreatedAt", data_type: "bigint", is_nullable: "YES" },
      ]);
      expect(await runner.manager.getRepository(SessionNote).count()).toBeGreaterThan(0);
      expect((await runner.manager.getRepository(SessionNoteMute).findOneByOrFail(ref)).sessionCreatedAt).toBeNull();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it("[TC-PDCOORD-214] distinguishes tmux sessions on PostgreSQL, where bigint creation times are returned as text", async () => {
    const [here, there] = [hosts[0]!, hosts[4]!];
    const org = here.organizationId;
    const from = { hostId: here.id, backend: "tmux" as const, sessionKey: "$800" };
    const to = { ...from, hostId: there.id };
    const made = { ...report([800])[0]!, createdAt: 1_797_000_000 };
    for (const { hostId } of [from, to]) {
      await db.getRepository(Host).update({ id: hostId }, { lastHeartbeat: { sessions: [made] } as Host["lastHeartbeat"] });
    }
    const notes = service();
    const old = await notes.send(org, to, await notes.sessionSender(org, from), "question");
    await notes.send(org, from, await notes.sessionSender(org, to), "answer");
    await notes.setAccepting(org, to, false);
    await notes.noteHeartbeat(to.hostId, [made]);
    expect(await notes.read(org, to)).toMatchObject({ unread: 1, accepting: false });
    await notes.noteHeartbeat(to.hostId, [{ ...made, createdAt: made.createdAt + 1 }]);
    expect(await notes.read(org, to)).toMatchObject({ unread: 0, accepting: true });
    expect((await notes.sent(org, from, [old.id], 20)).notes[0]?.fate).toBe("ended");
    expect((await notes.sent(org, to, undefined, 20)).notes).toEqual([]);
  });
});

describe("[TC-PDCOORD-171] what became of a sent note, on PostgreSQL", () => {
  it("[TC-PDCOORD-171] a note, its reply and their ends are found among a month of notes, through an index", async () => {
    // Two hosts of one organization, and a session on each that no kept note names.
    const [here, there] = [hosts[0]!, hosts[4]!];
    const organizationId = here.organizationId;
    const asker = { hostId: here.id, backend: "tmux" as const, sessionKey: "$900" };
    const answerer = { hostId: there.id, backend: "tmux" as const, sessionKey: "$901" };
    for (const { hostId, sessionKey } of [asker, answerer]) {
      await db.getRepository(Host).update({ id: hostId }, { lastHeartbeat: { sessions: [{ name: "web", tmuxId: sessionKey, attached: 0, windows: 1 }] } as Host["lastHeartbeat"] });
    }
    const notes = service();
    const question = await notes.send(organizationId, answerer, await notes.sessionSender(organizationId, asker), "which branch?");
    expect(await notes.list(organizationId, answerer, { unreadOnly: true, limit: 0 })).toEqual({ notes: [], unread: 1, more: 1, newestAt: question.createdAt });
    const reply = await notes.replyTarget(organizationId, answerer, question.id);
    expect(reply).toEqual(asker);
    clock.now += 1_000;
    const answer = await notes.send(organizationId, reply, await notes.sessionSender(organizationId, answerer), "release/1");
    clock.now += 1_000;
    await notes.ack(organizationId, answerer, [question.id], "session");

    const asked = { id: question.id, toName: "web", toHost: "build-4", createdAt: question.createdAt, fate: "read" as const, at: new Date(clock.now).toISOString() };
    const sent = await sentBy(async () => {
      expect(await notes.sent(organizationId, asker, [question.id, answer.id], 20)).toEqual({ notes: [asked], more: 0 });
      expect(await notes.sent(organizationId, asker, undefined, 20)).toEqual({ notes: [asked], more: 0 });
    });
    expect(sent.length).toBeGreaterThan(1);
    for (const one of sent) {
      const { scans, rows } = await readBy(one);
      expect([one.sql, scans.includes("Seq Scan"), rows <= 50 ? "few" : rows]).toEqual([one.sql, false, "few"]);
    }
  });
});
