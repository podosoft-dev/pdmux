import type { NoteKind, NoteSenderKind } from "@pdmux/core";
import { createHash } from "node:crypto";
import { In, MoreThanOrEqual, type Repository } from "typeorm";

import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { Host } from "../hosts/host.entity";
import type { NoticeLocale } from "../notifications/notice-copy";
import { DELIVERABLE_SQL, isDeliverable, keptSince, READABLE_SQL } from "./note-lifetime";
import { sessionOfSenderKey, sessionSenderKey, type NoteSessionRef } from "./note-session";
import type { NoteReader, SessionNote } from "./session-note.entity";

/**
 * The notes sessions exchanged, for people (`docs/SESSION-NOTES.md` §2). Reading marks nothing.
 *
 * ⚠ WHO MAY SEE WHAT IS THE RULE OF THE OTHER NOTE ROUTES, AND NO OTHER: the caller's one scope
 * (`resolveScopeId`), and a host that is filed under it now. A note is given when the host of at
 * least one end is. An end on a host of somebody else's is `hidden`: no name, no host and no id, and
 * nothing it is called can be found by searching. A sender whose host is gone is nobody else's: it
 * keeps the name it had, without a host. A team share opens no notes, here as there.
 */

/** Notes in one page of a session's exchange, and the most a reader may ask for. */
export const EXCHANGE_PAGE = 50;
/** Notes one answer says the `rev` of under its page (`ExchangePage.revs`); a reader that has more asks on from there. */
export const EXCHANGE_REVS = 500;
/** Pairs of ends in one page of the organization's exchanges. */
export const EXCHANGES_PAGE = 30;

/**
 * One end of a note. `key` is the same on every note of one end, whatever it was called then, and
 * another for anybody else of its name: what `exchanges` counts together (`endKey`).
 */
export type ExchangeEnd =
  | {
      kind: "session";
      hidden: false;
      key: string;
      /** These four are null together, for a sender whose host was removed. */
      hostId: string | null;
      hostLabel: string | null;
      backend: "native" | "tmux" | null;
      sessionKey: string | null;
      /** The sender's name when it sent the note; the receiver's, in its host's last report while it ran. */
      name: string;
      ended: boolean;
      /** When it ended; null while it runs, and where its host was removed first. With the key, it names one session: a tmux id is used again. */
      endedAt: string | null;
    }
  /** A session the reader cannot see. ⚠ IT HAS NO `key`: one would tell how many there are, and which note is whose. */
  | { kind: "session"; hidden: true }
  /** `mine`: the person who reads left it. Only a person signed in is told so; `key` is no id to compare with. */
  | { kind: Exclude<NoteSenderKind, "session">; key: string; name: string; mine?: true };

export interface ExchangeNote {
  id: string;
  from: ExchangeEnd;
  to: ExchangeEnd;
  kind: NoteKind;
  /** As it was left; pdmux's overlap notice in the reader's language, where that was kept (`SessionNote.textKo`). */
  text: string;
  createdAt: string;
  readAt: string | null;
  /** Who marked it read, the session or a person for it; null while unread, and where that was not kept. */
  readBy: NoteReader | null;
  /** Whether the session can still receive it; false for a note kept for people alone. */
  deliverable: boolean;
}

export interface ExchangePage {
  /** Newest first. `rev`: what the note reads like now (`revOf`). */
  notes: (ExchangeNote & { direction: "received" | "sent"; rev: string })[];
  /** The cursor of the next older page, or null at the end. */
  next: string | null;
  /** Days a note is kept for people; 0 keeps it only while a session can receive it. */
  retentionDays: number;
  /** When the session these notes are of ended; null while it runs. */
  endedAt: string | null;
  /** The server's time of this answer: what a reader gives back as `at` to stay with the session they opened. */
  asOf: string;
  /**
   * For a reader that gave `since`: the `rev` of every note under this page down to that time, one after another.
   * It is how a reader with many pages open knows which of them to read again, and that the others did not change.
   */
  revs?: string;
  /** With `revs`: the cursor to ask on from where there are more of them, or null. */
  revsNext?: string | null;
}

/** What a reader asks of a session's exchange. */
export interface ExchangeAsked {
  cursor?: string;
  limit?: number;
  since?: Date;
}

export interface ExchangesPage {
  /**
   * The pair whose last note is newest first. Its two ends are `last.from` and `last.to`.
   * `foundInLast`: the last note is one of those the search found, by its stored text too.
   */
  exchanges: { last: ExchangeNote; notes: number; unread: number; foundInLast: boolean }[];
  next: string | null;
  retentionDays: number;
}

export interface Reading {
  organizationId: string;
  now: number;
  retentionDays: number;
  /** The language of the reader's screen; without one a note reads as it is stored. */
  locale?: NoticeLocale;
  /** The person signed in who reads (`readerOf`): their own notes are marked `mine`. */
  reader?: string;
}

/** What a person's notes are filed under: their id, never their name. */
export function personSenderKey(userId: string): string {
  return `person:${userId}`;
}

/** Who reads, as their notes are filed; undefined for an API key, which is nobody at a screen. */
export function readerOf(session: Pick<AuthSession, "user" | "apiKey">): string | undefined {
  return session.apiKey ? undefined : personSenderKey(session.user.id);
}

/** Where a note has pdmux's words in a language beside `text`, which is English. */
const WORDS_IN: Readonly<Record<NoticeLocale, "textKo" | null>> = { en: null, ko: "textKo" };

/** The text a reader sees: their language's words where the note has them, what is stored otherwise. */
function textFor(row: SessionNote, locale: NoticeLocale | undefined): string {
  const words = locale && WORDS_IN[locale];
  return (words && row[words]) ?? row.text;
}

/** One session: `endedAt` null for the one that runs under the id now. */
interface ExchangeSession extends NoteSessionRef {
  endedAt: Date | null;
}

/** The last row of a page, as its cursor says it. */
const CURSOR = /^(\d{1,15})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

function cursorOf(row: Pick<SessionNote, "createdAt" | "id">): string {
  return Buffer.from(`${row.createdAt.getTime()}.${row.id}`).toString("base64url");
}

/** The condition (after ` AND `) and the parameters that go on from `cursor`. */
function after(cursor: string | undefined): { sql: string; parameters: Record<string, unknown> } {
  if (cursor === undefined) return { sql: "", parameters: {} };
  const match = CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!match) throw new AppException("INVALID_CURSOR", "The notes cursor is invalid", 400);
  return {
    sql: ` AND ("createdAt" < :cursorAt OR ("createdAt" = :cursorAt AND "id" < :cursorId))`,
    parameters: { cursorAt: new Date(Number(match[1])), cursorId: match[2] },
  };
}

/** Runs SQL with `:name` parameters on either database. */
export function query<T>(notes: Repository<SessionNote>, sql: string, parameters: Record<string, unknown>): Promise<T[]> {
  const [text, values] = notes.manager.connection.driver.escapeQueryWithParameters(sql, parameters, {});
  return notes.manager.query(text, values) as Promise<T[]>;
}

/**
 * The readable notes of the organization with the hosts of their two ends, where at least one is the
 * organization's. A sending session's host is in its key (`sessionSenderKey`); `fromHost` is null for
 * any other sender, and for a host that was removed.
 */
export const VISIBLE_FROM = `
  FROM "session_notes" note
  LEFT JOIN "hosts" "toHost" ON "toHost"."id" = note."hostId"
  LEFT JOIN "hosts" "fromHost" ON note."senderKind" = 'session' AND CAST("fromHost"."id" AS varchar(36)) = substr(note."senderKey", 9, 36)
  WHERE note."organizationId" = :organizationId AND ${READABLE_SQL}
    AND ("toHost"."organizationId" = :organizationId OR "fromHost"."organizationId" = :organizationId)`;

export const TO_HIDDEN = `"toHost"."organizationId" <> :organizationId`;
export const FROM_HIDDEN = `COALESCE("fromHost"."organizationId", :organizationId) <> :organizationId`;

/** The two ends as text, to group by (`endKey` says the same of a row). An ended session is not the one that has its tmux id now, and every hidden end is one. */
const TO_KEY = `CASE WHEN ${TO_HIDDEN} THEN 'hidden'
  ELSE 'session:' || CAST(note."hostId" AS varchar(36)) || '/' || note."backend" || '/' || note."sessionKey" || COALESCE(' ' || CAST(note."sessionEndedAt" AS varchar(40)), '') END`;
const FROM_KEY = `CASE WHEN ${FROM_HIDDEN} THEN 'hidden'
  ELSE COALESCE(note."senderKey", note."senderKind") || COALESCE(' ' || CAST(note."senderEndedAt" AS varchar(40)), '') END`;

/**
 * An end's `key`: the ids the groups go by, hashed, since a reader is given no person's and no run's
 * id, nor that of a removed host. With the organization in it, one person has another key in each.
 */
function endKey(row: SessionNote, id: string, ended: Date | null): string {
  return createHash("sha256").update(`${row.organizationId} ${id} ${ended?.toISOString() ?? ""}`).digest("hex").slice(0, 32);
}

/**
 * When the session that had this id at `at` ended, or null while it runs: the first end since then.
 * A later session with the same tmux id ends later.
 */
export async function endedSince(notes: Repository<SessionNote>, organizationId: string, session: NoteSessionRef, at: Date): Promise<Date | null> {
  const [received, sent] = await Promise.all([
    notes.findOne({ where: { organizationId, hostId: session.hostId, backend: session.backend, sessionKey: session.sessionKey, sessionEndedAt: MoreThanOrEqual(at) }, order: { sessionEndedAt: "ASC" }, select: { id: true, sessionEndedAt: true } }),
    notes.findOne({ where: { organizationId, senderKey: sessionSenderKey(session), senderEndedAt: MoreThanOrEqual(at) }, order: { senderEndedAt: "ASC" }, select: { id: true, senderEndedAt: true } }),
  ]);
  const ends = [received?.sessionEndedAt, sent?.senderEndedAt].flatMap((end) => end ?? []);
  return ends.sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
}

/**
 * What a search looks through: the stored text, the words the reader sees in its place (`textFor`), and
 * the two names. ⚠ A HIDDEN END'S NAME IS NOT SEARCHED: an answer would say that the name exists.
 */
export function matches(locale: NoticeLocale | undefined): string {
  const has = (value: string): string => `LOWER(${value}) LIKE LOWER(:pattern) ESCAPE '\\'`;
  const words = locale && WORDS_IN[locale];
  return `(${has('note."text"')}${words ? ` OR ${has(`note."${words}"`)}` : ""}
  OR (NOT (${TO_HIDDEN}) AND ${has('COALESCE(note."sessionName", note."sessionKey")')})
  OR (NOT (${FROM_HIDDEN}) AND ${has('COALESCE(note."senderSessionName", note."senderName")')}))`;
}

/** A typed text as a pattern that holds it anywhere: `%`, `_` and the escape itself are literal. */
export function containing(typed: string): string {
  return `%${typed.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

export function parametersOf(reading: Reading): Record<string, unknown> {
  return { organizationId: reading.organizationId, now: new Date(reading.now), since: keptSince(reading.now, reading.retentionDays) };
}

const short = (value: unknown, length: number): string => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, length);

/**
 * A note in 16 characters, for a reader to compare with what it shows: 6 that name the note, 5 of what it says and
 * whether it was read, 5 of its two ends. ⚠ EVERYTHING OF A NOTE THAT CAN CHANGE IS IN IT, as this reader sees it, or a
 * screen goes on showing what was. Not that a note already read can be received no more: nothing shows that.
 */
function revOf(note: ExchangeNote): string {
  return short(note.id, 6) + short([note.kind, note.text, note.createdAt, note.readAt, note.readBy, note.readAt === null && note.deliverable], 5) + short([note.from, note.to], 5);
}

/** A session's exchange: what it received and what it sent, newest first. The caller has checked the session's host. */
export async function readExchange(notes: Repository<SessionNote>, reading: Reading, session: ExchangeSession, asked: ExchangeAsked = {}): Promise<ExchangePage> {
  const { limit = EXCHANGE_PAGE, since } = asked;
  const { rows, more } = await exchanged(notes, reading, session, limit, asked.cursor);
  const next = nextOf(more, rows);
  const isReceiver = (row: SessionNote): boolean =>
    row.hostId === session.hostId && row.backend === session.backend && row.sessionKey === session.sessionKey && (row.sessionEndedAt?.getTime() ?? null) === (session.endedAt?.getTime() ?? null);
  const under = since && next !== null ? await exchanged(notes, reading, session, EXCHANGE_REVS, next, since) : { rows: [], more: false };
  return {
    notes: rows.map(({ row, note }) => ({ ...note, direction: isReceiver(row) ? "received" : "sent", rev: revOf(note) })),
    next,
    retentionDays: reading.retentionDays,
    endedAt: session.endedAt?.toISOString() ?? null,
    asOf: new Date(reading.now).toISOString(),
    ...(since ? { revs: under.rows.map(({ note }) => revOf(note)).join(""), revsNext: nextOf(under.more, under.rows) } : {}),
  };
}

/** At most `limit` of a session's notes that go on from `cursor`, newest first, none older than `since`; and whether there are more. */
async function exchanged(notes: Repository<SessionNote>, reading: Reading, session: ExchangeSession, limit: number, cursor?: string, since?: Date): Promise<{ rows: Loaded[]; more: boolean }> {
  const from = after(cursor);
  const ended = (column: string): string => (session.endedAt ? `note."${column}" = :endedAt` : `note."${column}" IS NULL`);
  const rows = await query<{ id: string }>(
    notes,
    `SELECT "id" FROM (SELECT note."id" AS "id", note."createdAt" AS "createdAt" ${VISIBLE_FROM}
       AND ((note."hostId" = :hostId AND note."backend" = :backend AND note."sessionKey" = :sessionKey AND ${ended("sessionEndedAt")})
         OR (note."senderKey" = :senderKey AND ${ended("senderEndedAt")}))) AS found
     WHERE 1 = 1${from.sql}${since ? ' AND "createdAt" >= :downTo' : ""} ORDER BY "createdAt" DESC, "id" DESC LIMIT ${limit + 1}`,
    {
      ...parametersOf(reading), ...from.parameters,
      ...(since ? { downTo: since } : {}),
      hostId: session.hostId, backend: session.backend, sessionKey: session.sessionKey,
      senderKey: sessionSenderKey(session),
      ...(session.endedAt ? { endedAt: session.endedAt } : {}),
    },
  );
  return { rows: await load(notes, reading, rows.slice(0, limit).map((row) => row.id)), more: rows.length > limit };
}

/** The organization's exchanges: one entry for each pair of ends, the one with the newest note first. */
export async function readExchanges(notes: Repository<SessionNote>, reading: Reading, options: { q?: string; cursor?: string }): Promise<ExchangesPage> {
  const from = after(options.cursor);
  const typed = options.q?.trim() ?? "";
  const rows = await query<{ id: string; notes: number | string; unread: number | string; foundInLast: number | string }>(
    notes,
    `WITH ends AS (
       SELECT note."id" AS "id", note."createdAt" AS "createdAt", ${TO_KEY} AS "toKey", ${FROM_KEY} AS "fromKey",
         CASE WHEN ${DELIVERABLE_SQL} AND note."readAt" IS NULL THEN 1 ELSE 0 END AS "unread",
         ${typed === "" ? "1" : `CASE WHEN ${matches(reading.locale)} THEN 1 ELSE 0 END`} AS "found" ${VISIBLE_FROM}
     ), pairs AS (
       SELECT "id", "createdAt", "unread", "found",
         CASE WHEN "toKey" < "fromKey" THEN "toKey" || ' > ' || "fromKey" ELSE "fromKey" || ' > ' || "toKey" END AS "pair"
       FROM ends
     ), ranked AS (
       SELECT "id", "createdAt", "found" AS "foundInLast",
         ROW_NUMBER() OVER (PARTITION BY "pair" ORDER BY "createdAt" DESC, "id" DESC) AS "place",
         COUNT(*) OVER (PARTITION BY "pair") AS "notes",
         SUM("unread") OVER (PARTITION BY "pair") AS "unread",
         MAX("found") OVER (PARTITION BY "pair") AS "found"
       FROM pairs
     )
     SELECT "id", "notes", "unread", "foundInLast" FROM ranked WHERE "place" = 1 AND "found" = 1${from.sql}
     ORDER BY "createdAt" DESC, "id" DESC LIMIT ${EXCHANGES_PAGE + 1}`,
    { ...parametersOf(reading), ...from.parameters, ...(typed === "" ? {} : { pattern: containing(typed) }) },
  );
  const shown = rows.slice(0, EXCHANGES_PAGE);
  const counts = new Map(shown.map((row) => [row.id, { notes: Number(row.notes), unread: Number(row.unread), foundInLast: Number(row.foundInLast) === 1 }]));
  const page = await load(notes, reading, shown.map((row) => row.id));
  return {
    exchanges: page.map(({ row, note }) => ({ last: note, ...(counts.get(row.id) ?? { notes: 1, unread: 0, foundInLast: true }) })),
    next: nextOf(rows.length > EXCHANGES_PAGE, page),
    retentionDays: reading.retentionDays,
  };
}

type VisibleSessionEnd = Extract<ExchangeEnd, { kind: "session"; hidden: false }>;

export interface HistoryPage {
  notes: ExchangeNote[];
  next: string | null;
  retentionDays: number;
  /** Choices across the whole visible history, independent of the filters. Empty on subsequent pages. */
  fromSessions: VisibleSessionEnd[];
  toSessions: VisibleSessionEnd[];
}

export interface HistoryOptions {
  q?: string;
  cursor?: string;
  locale?: NoticeLocale;
  fromHost?: string;
  toHost?: string;
  fromSession?: string;
  toSession?: string;
  read?: "read" | "unread";
}

interface Choice {
  end: VisibleSessionEnd;
  /** The sender can outlive its host. Its original key must stay on the server. */
  senderKey: string | null;
}

/**
 * Only the newest name of each visible session, including the ones on older pages. Rank in the
 * database so only one narrow row per session crosses the wire, without any note text. Resolve a
 * selected key against this same set: guessing a hidden host or session cannot reveal a match.
 */
async function choices(notes: Repository<SessionNote>, reading: Reading, side: "from" | "to"): Promise<Choice[]> {
  const sender = side === "from";
  const ranked = `SELECT note."id" AS "id",
    ROW_NUMBER() OVER (PARTITION BY ${sender ? FROM_KEY : TO_KEY} ORDER BY note."createdAt" DESC, note."id" DESC) AS "place"
    ${VISIBLE_FROM} AND ${sender ? `note."senderKind" = 'session' AND NOT (${FROM_HIDDEN})` : `NOT (${TO_HIDDEN})`}`;
  const rows = await notes.createQueryBuilder("entry")
    .select(["entry.id", "entry.organizationId", "entry.hostId", "entry.backend", "entry.sessionKey", "entry.sessionName", "entry.sessionEndedAt",
      "entry.senderKind", "entry.senderKey", "entry.senderName", "entry.senderSessionName", "entry.senderEndedAt"])
    .where(`entry.id IN (SELECT "id" FROM (${ranked}) AS ranked WHERE "place" = 1)`, parametersOf(reading))
    .orderBy("entry.createdAt", "DESC").addOrderBy("entry.id", "DESC").getMany();
  const hosts = await hostsOf(notes, reading, rows);
  return rows.flatMap((row) => {
    const end = sender ? senderOf(row, hosts, reading) : recipientOf(row, hosts);
    return end.kind === "session" && !end.hidden ? [{ end, senderKey: row.senderKey }] : [];
  });
}

/** Individual notes in the same scope and language as the grouped view. */
export async function readHistory(notes: Repository<SessionNote>, reading: Reading, options: HistoryOptions): Promise<HistoryPage> {
  const from = after(options.cursor);
  const first = options.cursor === undefined;
  const senders = first || options.fromSession ? await choices(notes, reading, "from") : [];
  const receivers = first || options.toSession ? await choices(notes, reading, "to") : [];
  const filters: string[] = [];
  const params = { ...parametersOf(reading), ...from.parameters };
  const typed = options.q?.trim();
  if (typed) {
    filters.push(matches(reading.locale));
    params.pattern = containing(typed);
  }
  if (options.read === "read") filters.push('note."readAt" IS NOT NULL');
  if (options.read === "unread") filters.push(`note."readAt" IS NULL AND ${DELIVERABLE_SQL}`);
  if (options.fromHost) {
    filters.push(`NOT (${FROM_HIDDEN}) AND "fromHost"."id" = :fromHost`);
    params.fromHost = options.fromHost.toLowerCase();
  }
  if (options.toHost) {
    filters.push(`NOT (${TO_HIDDEN}) AND "toHost"."id" = :toHost`);
    params.toHost = options.toHost.toLowerCase();
  }
  if (options.fromSession) {
    const chosen = senders.find(({ end }) => end.key === options.fromSession);
    if (!chosen) filters.push("1 = 0");
    else {
      filters.push(`NOT (${FROM_HIDDEN}) AND note."senderKey" = :senderKey`);
      params.senderKey = chosen.senderKey;
      filters.push(chosen.end.endedAt ? 'note."senderEndedAt" = :senderEnd' : 'note."senderEndedAt" IS NULL');
      if (chosen.end.endedAt) params.senderEnd = new Date(chosen.end.endedAt);
    }
  }
  if (options.toSession) {
    const chosen = receivers.find(({ end }) => end.key === options.toSession);
    if (!chosen) filters.push("1 = 0");
    else {
      filters.push(`NOT (${TO_HIDDEN}) AND note."hostId" = :hostId AND note."backend" = :backend AND note."sessionKey" = :sessionKey`);
      params.hostId = chosen.end.hostId;
      params.backend = chosen.end.backend;
      params.sessionKey = chosen.end.sessionKey;
      filters.push(chosen.end.endedAt ? 'note."sessionEndedAt" = :receiverEnd' : 'note."sessionEndedAt" IS NULL');
      if (chosen.end.endedAt) params.receiverEnd = new Date(chosen.end.endedAt);
    }
  }
  const rows = await query<{ id: string }>(notes,
    `SELECT "id" FROM (SELECT note."id" AS "id", note."createdAt" AS "createdAt" ${VISIBLE_FROM}
       ${filters.map((filter) => "AND " + filter).join(" ")}) AS found
     WHERE 1 = 1${from.sql} ORDER BY "createdAt" DESC, "id" DESC LIMIT ${EXCHANGE_PAGE + 1}`, params);
  const page = await load(notes, reading, rows.slice(0, EXCHANGE_PAGE).map((row) => row.id));
  return {
    notes: page.map(({ note }) => note),
    next: nextOf(rows.length > EXCHANGE_PAGE, page),
    retentionDays: reading.retentionDays,
    fromSessions: first ? senders.map(({ end }) => end) : [],
    toSessions: first ? receivers.map(({ end }) => end) : [],
  };
}

interface Loaded {
  row: SessionNote;
  note: ExchangeNote;
}

function nextOf(more: boolean, page: readonly Loaded[]): string | null {
  const last = page.at(-1);
  return more && last ? cursorOf(last.row) : null;
}

/** The notes with these ids, in this order, as a reader of the organization gets them. */
export async function load(
  notes: Repository<SessionNote>, reading: Reading, ids: readonly string[],
  /** Reads these in place of the whole texts, for a reader that shows a part of them. A note deleted since has none and is left out. */
  parts?: (ids: readonly string[]) => Promise<{ id: string; text: string; textKo: string | null }[]>,
): Promise<Loaded[]> {
  if (ids.length === 0) return [];
  const select = parts && notes.metadata.columns.map((column) => column.propertyName).filter((name) => name !== "text" && name !== "textKo");
  const found = new Map((await notes.find({ where: { id: In([...ids]) }, ...(select ? { select: select as (keyof SessionNote)[] } : {}) })).map((row) => [row.id, row]));
  const words = parts && new Map((await parts(ids)).map((part) => [part.id, part]));
  const rows = ids.flatMap((id) => {
    const row = found.get(id);
    const part = words?.get(id);
    if (!row || (words && !part)) return [];
    return part ? Object.assign(row, { text: part.text, textKo: part.textKo }) : row;
  });
  const hosts = await hostsOf(notes, reading, rows);
  return rows.map((row) => ({ row, note: noteOf(row, hosts, reading) }));
}

/** The hosts there are: the label of one the reader can see, null for one they cannot. */
type Hosts = ReadonlyMap<string, string | null>;

/** A note with what the reader may see of its ends. */
function noteOf(row: SessionNote, hosts: Hosts, reading: Reading): ExchangeNote {
  return {
    id: row.id,
    from: senderOf(row, hosts, reading),
    to: recipientOf(row, hosts),
    kind: row.kind,
    text: textFor(row, reading.locale),
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
    readBy: row.readBy,
    deliverable: isDeliverable(row, reading.now),
  };
}

async function hostsOf(notes: Repository<SessionNote>, reading: Reading, rows: readonly SessionNote[]): Promise<Hosts> {
  const hostIds = [...new Set(rows.flatMap((row) => [row.hostId, sessionOfSenderKey(row.senderKey)?.hostId ?? row.hostId]))];
  const hosts = new Map<string, string | null>();
  // History choices can span more hosts than fit in one SQLite parameter list.
  for (let start = 0; start < hostIds.length; start += 500) {
    const known = await notes.manager.getRepository(Host).find({ where: { id: In(hostIds.slice(start, start + 500)) }, select: { id: true, label: true, organizationId: true } });
    for (const host of known) hosts.set(host.id, host.organizationId === reading.organizationId ? host.label : null);
  }
  return hosts;
}

function recipientOf(row: SessionNote, hosts: Hosts): ExchangeEnd {
  return sessionEnd(hosts, row, endKey(row, sessionSenderKey(row), row.sessionEndedAt), row.sessionName ?? row.sessionKey, row.sessionEndedAt);
}

function senderOf(row: SessionNote, hosts: Hosts, reading: Reading): ExchangeEnd {
  const key = endKey(row, row.senderKey ?? row.senderKind, row.senderEndedAt);
  if (row.senderKind !== "session") {
    const mine = row.senderKind === "person" && reading.reader !== undefined && row.senderKey === reading.reader;
    return { kind: row.senderKind, key, name: row.senderName, ...(mine ? { mine } : {}) };
  }
  return sessionEnd(hosts, sessionOfSenderKey(row.senderKey), key, row.senderSessionName ?? withoutHost(row.senderName), row.senderEndedAt);
}

/** A note from before the session's own name was kept has it with the host's label after it (`sessionSender`). */
function withoutHost(senderName: string): string {
  return senderName.replace(/ \([^(]*\)$/, "") || senderName;
}

function sessionEnd(hosts: Hosts, session: NoteSessionRef | null, key: string, name: string, ended: Date | null): ExchangeEnd {
  const hostLabel = session ? hosts.get(session.hostId) : undefined;
  if (hostLabel === null) return { kind: "session", hidden: true };
  const endedAt = ended?.toISOString() ?? null;
  if (!session || hostLabel === undefined) return { kind: "session", hidden: false, key, hostId: null, hostLabel: null, backend: null, sessionKey: null, name, ended: true, endedAt };
  return { kind: "session", hidden: false, key, hostId: session.hostId, hostLabel, backend: session.backend, sessionKey: session.sessionKey, name, ended: ended !== null, endedAt };
}
