import type { DataSource, EntityManager, Repository } from "typeorm";

import { containing, FROM_HIDDEN, matches, parametersOf, query, type Reading, TO_HIDDEN, VISIBLE_FROM } from "../notes/note-exchange";
import { type NoteSessionRef, sessionSenderKey, sessionOfSenderKey } from "../notes/note-session";
import type { SessionNote } from "../notes/session-note.entity";
import { instanceSql } from "./chat-seen.entity";

/** Runs SQL with `:name` parameters on either database. */
export function runSql<T>(manager: EntityManager, sql: string, parameters: Record<string, unknown>): Promise<T[]> {
  const [text, values] = manager.connection.driver.escapeQueryWithParameters(sql, parameters, {});
  return manager.query(text, values) as Promise<T[]>;
}

/**
 * ⚠ THE ONE PLACE THAT COMPARES A MESSAGE'S TIME WITH WHAT WAS SEEN. PostgreSQL can hold microseconds (a column
 * default) and a browser gives milliseconds back, so the message is cut to milliseconds first: 12:00:00.123456 marked
 * seen with 12:00:00.123 is seen. SQLite holds what the application wrote, milliseconds.
 */
function atMillis(db: DataSource, column: string): string {
  return db.options.type === "postgres" ? `date_trunc('milliseconds', ${column})` : column;
}

/** A time as either database gives it from a raw query. */
export function momentFrom(value: Date | string): Date {
  if (value instanceof Date) return value;
  return new Date(/^\d{4}-\d{2}-\d{2} /.test(value) ? `${value.replace(" ", "T")}Z` : value);
}

/**
 * Unseen by one person: after their organization's `since` and after what they saw of the session, `column` being the
 * time of this kind of message. ⚠ THE PLAIN COMPARISON BESIDE THE CUT ONE IS WHAT LETS THE TIME'S INDEX BE USED, and
 * changes no answer: a time cut to milliseconds that is after `since` was after it before the cut.
 *
 * A message is stamped before its write commits (12 to 74 ms measured), so one stamped before a mark can appear after
 * the read that the mark came from, and is then taken as seen. Accepted: closing it takes a sequence both sides read.
 */
function unseen(
  db: DataSource, message: string, session: { hostId: string; backend: string; sessionKey: string; instance: string }, since: string, column: "notesAt" | "answersAt",
): string {
  const at = atMillis(db, message);
  return `${message} > ${since} AND ${at} > ${since} AND NOT EXISTS (SELECT 1 FROM "chat_seen" seen WHERE seen."userId" = :userId AND seen."hostId" = ${session.hostId}
    AND seen."backend" = ${session.backend} AND seen."sessionKey" = ${session.sessionKey} AND seen."instance" = ${session.instance} AND seen."${column}" >= ${at})`;
}

/** The sending session's backend, out of its key (`sessionSenderKey`: "session:", its host's id, "/native/"). */
const SENDER_BACKEND = `CASE WHEN substr(note."senderKey", 45, 8) = '/native/' THEN 'native' ELSE 'tmux' END`;

/** One session of the notes: what it received or sent while it was the one that ended at `endedAt`, or runs. */
export interface NoteGroup {
  hostId: string;
  backend: "native" | "tmux";
  sessionKey: string;
  /** ⚠ Always null for a native session, whose notes are one group whenever they were closed: `noteEnds` says when it ended. */
  endedAt: Date | null;
  /** `instanceOf` the session. */
  instance: number;
  /** The newest note of the group, its direction, and the name it has for this session. */
  noteId: string;
  at: Date;
  direction: "received" | "sent";
  name: string;
  /** Notes in the group. */
  count: number;
}

interface NoteRow {
  id: string;
  createdAt: Date | string;
  hostId: string;
  backend: "native" | "tmux";
  sessionKey: string;
  senderKey: string | null;
  endedAt: Date | string | null;
  instance: number | string;
  name: string | null;
  total: number | string;
}

export interface NoteFilter {
  /** Only what this person has not seen, and did not leave; the sessions that received them. */
  unseenBy?: { userId: string; since: Date };
  /** Only the sessions that notes matching this text are of, the newest such note. */
  q?: string;
  /** Only this session: the one that runs where `endedAt` is null, else the one that ended then. Of a native id there is one, whatever `endedAt` says. */
  session?: { hostId: string; backend: "native" | "tmux"; sessionKey: string; endedAt: Date | null };
}

/**
 * The newest note and the count of each session with readable notes, one statement for each end. Who may see which end
 * is `note-exchange.ts`'s: a hidden end has no session here.
 */
export async function noteGroups(notes: Repository<SessionNote>, reading: Reading, filter: NoteFilter): Promise<NoteGroup[]> {
  const db = notes.manager.connection;
  const conditions: string[] = [];
  const parameters: Record<string, unknown> = parametersOf(reading);
  if (filter.unseenBy) {
    conditions.push(`(note."senderKey" IS NULL OR note."senderKey" <> :me)`,
      unseen(db, `note."createdAt"`, {
        hostId: `note."hostId"`, backend: `note."backend"`, sessionKey: `note."sessionKey"`, instance: instanceSql(`note."backend"`, `note."sessionCreatedAt"`),
      }, ":seenSince", "notesAt"));
    Object.assign(parameters, { userId: filter.unseenBy.userId, me: `person:${filter.unseenBy.userId}`, seenSince: filter.unseenBy.since });
  }
  if (filter.q) {
    conditions.push(matches(reading.locale));
    parameters.pattern = containing(filter.q);
  }
  const where = conditions.map((condition) => `AND (${condition})`).join(" ");
  const grouped = (side: "received" | "sent"): Promise<NoteRow[]> => {
    const received = side === "received";
    // A group is of one instance, so that a mark names the session its notes are of.
    const partition = `${received ? `"hostId", "backend", "sessionKey"` : `"senderKey"`}, "endedAt", "instance"`;
    const backend = received ? `note."backend"` : SENDER_BACKEND;
    const ended = received ? `note."sessionEndedAt"` : `note."senderEndedAt"`;
    const columns = `${received
      ? `note."hostId" AS "hostId", NULL AS "senderKey", COALESCE(note."sessionName", note."sessionKey") AS "name"`
      : `"fromHost"."id" AS "hostId", note."senderKey" AS "senderKey", COALESCE(note."senderSessionName", note."senderName") AS "name"`},
      note."backend" AS "backend", note."sessionKey" AS "sessionKey", CASE WHEN ${backend} = 'native' THEN NULL ELSE ${ended} END AS "endedAt",
      ${instanceSql(backend, received ? `note."sessionCreatedAt"` : `note."senderSessionCreatedAt"`)} AS "instance"`;
    const visible = received ? `NOT (${TO_HIDDEN})` : `note."senderKind" = 'session' AND "fromHost"."id" IS NOT NULL AND NOT (${FROM_HIDDEN})`;
    // One session is asked for by the columns of its side.
    let one = "";
    if (filter.session) {
      const { endedAt, ...ref } = filter.session;
      const of = received ? `note."hostId" = :oneHost AND note."backend" = :oneBackend AND note."sessionKey" = :oneKey` : `note."senderKey" = :oneSender`;
      one = `AND ${of}${ref.backend === "native" ? "" : ` AND ${ended} ${endedAt ? "= :oneEnd" : "IS NULL"}`}`;
      Object.assign(parameters, { oneHost: ref.hostId, oneBackend: ref.backend, oneKey: ref.sessionKey, oneSender: sessionSenderKey(ref), ...(endedAt ? { oneEnd: endedAt } : {}) });
    }
    return query<NoteRow>(notes, `SELECT * FROM (
        SELECT found.*, ROW_NUMBER() OVER (PARTITION BY ${partition} ORDER BY "createdAt" DESC, "id" DESC) AS "place",
          COUNT(*) OVER (PARTITION BY ${partition}) AS "total"
        FROM (SELECT note."id" AS "id", note."createdAt" AS "createdAt", ${columns} ${VISIBLE_FROM} AND ${visible} ${where} ${one}) AS found
      ) AS ranked WHERE "place" = 1`, parameters);
  };
  const sides: ("received" | "sent")[] = filter.unseenBy ? ["received"] : ["received", "sent"];
  const groups: NoteGroup[] = [];
  for (const side of sides) {
    for (const row of await grouped(side)) {
      // A sent note's session is in the sender's key: `backend` and `sessionKey` of the row are the receiver's.
      const sender = side === "sent" ? sessionOfSenderKey(row.senderKey) : null;
      if (side === "sent" && !sender) continue;
      groups.push({
        hostId: sender?.hostId ?? row.hostId, backend: sender?.backend ?? row.backend, sessionKey: sender?.sessionKey ?? row.sessionKey,
        endedAt: row.endedAt === null ? null : momentFrom(row.endedAt),
        instance: Number(row.instance),
        noteId: row.id, at: momentFrom(row.createdAt), direction: side, name: row.name ?? "", count: Number(row.total),
      });
    }
  }
  return groups;
}

/** More ids, times or keys than this are asked for in parts: a statement takes a limited number of values. */
const PER_STATEMENT = 400;

/** One session of an id, as `noteEnds` is asked and answers. */
export type NoteSession = NoteSessionRef & { instance: number };

export const noteSessionKey = (session: NoteSession): string => `${sessionSenderKey(session)}@${session.instance}`;

/** What the notes kept of a session say of its end: null where one of a native session's is still open. */
export interface NoteEnd {
  endedAt: Date | null;
  name: string;
}

/**
 * When these sessions ended, by the notes kept of them, for what does not say so itself: an AI chat, and anything of a
 * native session. A tmux session is answered for where notes with its creation time were closed. A native one is all of
 * its id: its newest end, or null while a note of it is open. One that no readable note is of is not in the answer.
 */
export async function noteEnds(notes: Repository<SessionNote>, reading: Reading, asked: readonly NoteSession[]): Promise<Map<string, NoteEnd>> {
  const ends = new Map<string, NoteEnd>();
  for (let start = 0; start < asked.length; start += PER_STATEMENT) {
    const part = asked.slice(start, start + PER_STATEMENT);
    const closed = (backend: string, ended: string, createdAt: string): string =>
      `(${backend} = 'native' OR (${ended} IS NOT NULL AND ${createdAt} IN (:...times)))`;
    const rows = await query<NoteRow>(notes, `SELECT note."hostId" AS "hostId", note."backend" AS "backend", note."sessionKey" AS "sessionKey", NULL AS "senderKey",
        note."sessionEndedAt" AS "endedAt", ${instanceSql(`note."backend"`, `note."sessionCreatedAt"`)} AS "instance", COALESCE(note."sessionName", note."sessionKey") AS "name" ${VISIBLE_FROM}
        AND NOT (${TO_HIDDEN}) AND note."hostId" IN (:...hosts) AND note."sessionKey" IN (:...sessionKeys) AND ${closed(`note."backend"`, `note."sessionEndedAt"`, `note."sessionCreatedAt"`)}
      UNION
      SELECT note."hostId" AS "hostId", note."backend" AS "backend", note."sessionKey" AS "sessionKey", note."senderKey" AS "senderKey",
        note."senderEndedAt" AS "endedAt", ${instanceSql(SENDER_BACKEND, `note."senderSessionCreatedAt"`)} AS "instance", note."senderSessionName" AS "name" ${VISIBLE_FROM}
        AND NOT (${FROM_HIDDEN}) AND note."senderKey" IN (:...keys) AND ${closed(SENDER_BACKEND, `note."senderEndedAt"`, `note."senderSessionCreatedAt"`)}`,
    {
      ...parametersOf(reading), times: [...new Set(part.map((session) => session.instance))], hosts: [...new Set(part.map((session) => session.hostId))],
      sessionKeys: [...new Set(part.map((session) => session.sessionKey))], keys: [...new Set(part.map((session) => sessionSenderKey(session)))],
    });
    for (const row of rows) {
      const key = noteSessionKey({ ...(sessionOfSenderKey(row.senderKey) ?? row), instance: Number(row.instance) });
      const known = ends.get(key);
      const endedAt = row.endedAt === null ? null : momentFrom(row.endedAt);
      if (!known || (known.endedAt && (!endedAt || endedAt > known.endedAt))) ends.set(key, { endedAt, name: row.name ?? "" });
    }
  }
  return ends;
}

/** The newest message of one chat that is in the group, and how many there are. */
export interface ChatGroup {
  conversationId: string;
  messageId: string;
  role: "user" | "assistant";
  at: Date;
  count: number;
}

export interface ChatFilter {
  /** Only AI answers this person has not seen; `since` by organization. */
  unseenBy?: { userId: string; since: ReadonlyMap<string, Date> };
  q?: string;
}

/**
 * The newest kept message of each of these chats, and with a filter how many match it. The caller has decided which
 * chats it may read, and `organizations` says how long each of their organizations keeps messages.
 */
export async function chatGroups(
  db: DataSource, chats: readonly { id: string; organizationId: string }[], keptFrom: ReadonlyMap<string, Date>, filter: ChatFilter,
): Promise<ChatGroup[]> {
  const groups: ChatGroup[] = [];
  for (let start = 0; start < chats.length; start += PER_STATEMENT) {
    const batch = chats.slice(start, start + PER_STATEMENT);
    const organizations = [...new Set(batch.map((chat) => chat.organizationId))];
    const parameters: Record<string, unknown> = { ids: batch.map((chat) => chat.id) };
    const byOrganization = organizations.map((organizationId, index) => {
      parameters[`organization${index}`] = organizationId;
      parameters[`kept${index}`] = keptFrom.get(organizationId);
      const conditions = [`c."organizationId" = :organization${index}`, `m."createdAt" > :kept${index}`];
      if (filter.unseenBy) {
        parameters[`seen${index}`] = filter.unseenBy.since.get(organizationId);
        conditions.push(unseen(db, `m."createdAt"`, { hostId: `c."hostId"`, backend: `c."backend"`, sessionKey: `c."sessionKey"`, instance: instanceSql(`c."backend"`, `c."sessionCreatedAt"`) }, `:seen${index}`, "answersAt"));
      }
      return `(${conditions.join(" AND ")})`;
    });
    const conditions = [`m."conversationId" IN (:...ids)`, `(${byOrganization.join(" OR ")})`];
    if (filter.unseenBy) {
      // The earliest of the organizations' times, outside the alternatives, is what the time's index is asked with.
      conditions.push(`m."role" = 'assistant'`, `m."createdAt" > :earliest`);
      parameters.userId = filter.unseenBy.userId;
      parameters.earliest = new Date(Math.min(...organizations.map((organizationId) => filter.unseenBy!.since.get(organizationId)!.getTime())));
    }
    if (filter.q) {
      conditions.push(`LOWER(m."text") LIKE LOWER(:pattern) ESCAPE '\\'`);
      parameters.pattern = containing(filter.q);
    }
    // With no filter nothing is counted, and the newest message is found by the page index without reading the others.
    if (!filter.unseenBy && !filter.q) conditions.push(`m."sequence" IN (SELECT MAX("sequence") FROM "conversation_messages" WHERE "conversationId" IN (:...ids) GROUP BY "conversationId")`);
    const rows = await runSql<{ id: string; conversationId: string; role: "user" | "assistant"; createdAt: Date | string; total: number | string }>(
      db.manager,
      `SELECT * FROM (SELECT m."id" AS "id", m."conversationId" AS "conversationId", m."role" AS "role", m."createdAt" AS "createdAt",
          ROW_NUMBER() OVER (PARTITION BY m."conversationId" ORDER BY m."sequence" DESC) AS "place",
          COUNT(*) OVER (PARTITION BY m."conversationId") AS "total"
        FROM "conversation_messages" m JOIN "conversations" c ON c."id" = m."conversationId"
        WHERE ${conditions.join(" AND ")}) AS ranked WHERE "place" = 1`,
      parameters,
    );
    for (const row of rows) {
      groups.push({ conversationId: row.conversationId, messageId: row.id, role: row.role, at: momentFrom(row.createdAt), count: Number(row.total) });
    }
  }
  return groups;
}

/** Characters of a message that are read for its line: enough for the cut after white space is collapsed. */
const READ_LENGTH = 800;

/** What `\s` matches, `:blank` of `partOf`: a message can begin with more white space than is read of it. */
export const BLANK = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/**
 * The part of a text column that a line is cut from, by characters on both databases: from its first word, or from a
 * little before `:q` where it is in there.
 */
export function partOf(db: DataSource, column: string, q: boolean): string {
  const text = `ltrim(${column}, :blank)`;
  if (!q) return `substr(${text}, 1, ${READ_LENGTH})`;
  const found = db.options.type === "postgres" ? `strpos(lower(${text}), lower(:q))` : `instr(lower(${text}), lower(:q))`;
  return `substr(${text}, CASE WHEN ${found} > ${READ_LENGTH / 4} THEN ${found} - ${READ_LENGTH / 4} ELSE 1 END, ${READ_LENGTH})`;
}
