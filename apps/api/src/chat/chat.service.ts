import { In, type DataSource, type FindOptionsWhere } from "typeorm";

import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { cutText } from "../common/text-cut";
import { Conversation } from "../conversations/conversation.entity";
import { askIdentity, type ConversationService, type Last, type Summary } from "../conversations/conversations.service";
import { reported } from "../conversations/session-match";
import { resolveScopeId } from "../fleet/session-scope";
import { Host } from "../hosts/host.entity";
import type { NoticeLocale } from "../notifications/notice-copy";
import { type ExchangeEnd, load, readerOf, type Reading } from "../notes/note-exchange";
import { SessionNote } from "../notes/session-note.entity";
import { ChatSeen, instanceOf, instanceSql, NO_INSTANCE } from "./chat-seen.entity";
import {
  BLANK, type ChatGroup, chatGroups, momentFrom, type NoteEnd, noteEnds, type NoteFilter, type NoteGroup, noteGroups, type NoteSession, noteSessionKey, partOf, runSql,
} from "./chat-query";

/** Rows of one page of the session list. */
export const SESSIONS_PAGE = 40;
/** Characters of a message's line. */
export const LINE_LENGTH = 160;
/** Ended sessions that `unseen` gives, the newest; every running one is given. */
export const UNSEEN_ENDED = 200;
/** Characters before a match that a cut line keeps. */
const BEFORE_MATCH = 40;

export interface ChatRef {
  hostId: string;
  backend: "tmux" | "native";
  sessionKey: string;
}

/**
 * A session as a caller names it: by its parts (the ended one with `endedAt`), or by one of its AI chats. A native id
 * is one session, so its parts alone name it when it has ended too.
 */
export type SessionName = (ChatRef & { endedAt?: Date }) | { chat: string };

export interface ChatLine {
  kind: "note" | "prompt" | "answer";
  id: string;
  at: string;
  /** One line of at most `LINE_LENGTH` code points. */
  text: string;
  /** Notes only: the ends as `note-exchange.ts` gives them, and this session's side. */
  direction?: "received" | "sent";
  from?: ExchangeEnd;
  to?: ExchangeEnd;
}

export interface Waiting {
  kind: string;
  id: string;
  /** One line, cut as a message's line is. */
  text: string;
}

export interface UnseenRow extends ChatRef {
  hostLabel: string;
  name: string;
  ended: boolean;
  endedAt: string | null;
  notes: number;
  answers: number;
  /** What the connected chat asks; `id` differs from one ask to the next. */
  waiting: Waiting | null;
  /** The newest AI chat of a session whose end time is not known (`ended`, no `endedAt`): what names that row. */
  chat: string | null;
  /** The newest unseen message; null when the session only waits, and in the list of all sessions where there is none. */
  last: ChatLine | null;
}

export interface SessionRow extends UnseenRow {
  /** With `q`: the newest message that matches, cut around the match. */
  found?: ChatLine;
  /** This session's AI chats, newest first. */
  conversations: Summary[];
}

export type Show = "all" | "new" | "ai" | "notes";

/** Told that what a person has seen moved. */
export interface ChatEvents {
  publishChatSeen(userId: string): void;
}

/** A message of a row: which one, and when; its words are read for the rows that are sent. */
interface Pointer {
  kind: "note" | "prompt" | "answer";
  id: string;
  at: Date;
  direction?: "received" | "sent";
}

interface Chat {
  row: Conversation;
  host: Host;
  /** Its newest kept message, where the read asked for it. */
  last?: ChatGroup;
}

interface Row extends ChatRef {
  key: string;
  hostLabel: string;
  name: string;
  ended: boolean;
  endedAt: Date | null;
  notes: number;
  answers: number;
  waiting: Waiting | null;
  hasNotes: boolean;
  /** `instanceOf` the sessions that the row's notes are of. */
  noteInstances: Set<number>;
  chats: Chat[];
  /** The newest unseen message, and the newest one of any. */
  unseen: Pointer | null;
  newest: Pointer | null;
  found: Pointer | null;
}

interface Seen {
  scope: string;
  /** The organizations the caller reads whole: the active one and their personal one. */
  scopes: string[];
  /** Every organization whose messages the caller's lists can hold. */
  organizations: string[];
  chats: Chat[];
  since: Since;
  asOf: Date;
}

/** How far a person saw a session's notes and its AI's answers. */
export interface SeenTimes {
  notesAt?: Date;
  answersAt?: Date;
}

/** When counting began, by organization. */
interface Since {
  notes: Map<string, Date>;
  answers: Map<string, Date>;
}

const instanceOfChat = ({ backend, sessionCreatedAt }: Conversation): number => instanceOf(backend, sessionCreatedAt);

/** Whether the chat is of the session that its host reports under its id. */
function runs({ row, host }: Chat): boolean {
  const current = reported(host, row);
  return current !== undefined && instanceOf(row.backend, current.createdAt) === instanceOfChat(row);
}

const later = (a: Pointer | null, b: Pointer): Pointer => (a && a.at.getTime() >= b.at.getTime() ? a : b);

const impersonated = (session: AuthSession): boolean => {
  const by = session.session.impersonatedBy;
  return typeof by === "string" && by !== "";
};

/** An administrator who opened a session as this person looks, and leaves what they have seen alone. */
function assertOwnEyes(session: AuthSession): void {
  if (impersonated(session)) throw new AppException("FORBIDDEN", "What a person has seen is theirs to move", 403);
}

/** One line of a message: white space collapsed, cut by code points; around `q` where it is given and found. */
export function chatLineText(text: string, q?: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const wanted = q?.replace(/\s+/g, " ").trim();
  // Searched in the line itself: a lowered copy can be longer than it is, and the place found would not be its place.
  const found = wanted ? new RegExp(wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu").exec(line)?.index ?? -1 : -1;
  if (found < 0) return cutText(line, LINE_LENGTH).text;
  const characters = Array.from(line);
  let start = Math.max(0, Math.min(Array.from(line.slice(0, found)).length - BEFORE_MATCH, characters.length - LINE_LENGTH));
  // A line does not begin with a mark whose character was cut away.
  while (start > 0 && /^[\p{M}\u200d\ufe00-\ufe0f]/u.test(characters[start]!)) start -= 1;
  return cutText(characters.slice(start).join(""), LINE_LENGTH).text;
}

/** What a person is asked, as one line: the ask's text or its question, after the tool a permission is for. */
function waitingOf(kind: string, ask: NonNullable<Summary["ask"]>): Waiting {
  const body = ask.text || ask.questions?.[0]?.text || "";
  return { kind, id: askIdentity(ask), text: chatLineText(ask.tool ? `${ask.tool}: ${body}` : body) };
}

/** The order of the list: waiting first, then the newest message, then the key so that a page has one edge. */
function position(row: Row): { at: number; key: string } {
  const at = row.newest?.at ?? row.chats.reduce<Date>((newest, chat) => (chat.row.createdAt > newest ? chat.row.createdAt : newest), new Date(0));
  return { at: at.getTime(), key: row.key };
}

const newestFirst = (a: { at: number; key: string }, b: { at: number; key: string }): number =>
  b.at - a.at || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);

const CURSOR = /^(\d{1,16})\n(.*)$/s;
/** The position before every row: what follows a first page that held waiting rows alone. */
const FIRST = { at: Number.MAX_SAFE_INTEGER, key: "" };

const cursorOf = (edge: { at: number; key: string }): string => Buffer.from(`${edge.at}\n${edge.key}`).toString("base64url");

function edgeOf(cursor: string): { at: number; key: string } {
  const match = CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!match) throw new AppException("INVALID_CURSOR", "The sessions cursor is invalid", 400);
  return { at: Number(match[1]), key: match[2]! };
}

/**
 * What a person has not seen of the sessions' notes and AI chats, and the list of those sessions. ⚠ WHO MAY READ WHAT
 * IS THE RULE OF `note-exchange.ts` AND `ConversationService.reachable`, AND NO OTHER: this counts what those give.
 */
export class ChatService {
  constructor(
    private readonly db: DataSource,
    private readonly conversations: Pick<ConversationService, "reachable" | "scopesOf" | "since" | "summary" | "undelivered">,
    private readonly noteDays: (organizationId: string) => Promise<number>,
    private readonly events: ChatEvents,
    private readonly now: () => number = Date.now,
  ) {}

  private get notes() {
    return this.db.getRepository(SessionNote);
  }

  private async reading(session: AuthSession, scope: string, asOf: Date, locale?: NoticeLocale): Promise<Reading> {
    return { organizationId: scope, now: asOf.getTime(), retentionDays: await this.noteDays(scope), locale, reader: readerOf(session) };
  }

  /** The organizations the caller's lists count: the ones read whole, and whose hosts are shared to them. */
  private async organizations(session: AuthSession, sharedHosts: string[]): Promise<{ scopes: string[]; organizations: string[] }> {
    const scopes = await this.conversations.scopesOf(session);
    const shared = sharedHosts.length ? await this.db.getRepository(Host).find({ where: { id: In(sharedHosts) }, select: { id: true, organizationId: true } }) : [];
    return { scopes, organizations: [...new Set([...scopes, ...shared.map((host) => host.organizationId)])] };
  }

  /**
   * When counting began for each organization, written at the first look and never by a read again. A session an
   * administrator opened as this person writes nothing and uses now.
   */
  private async sinceOf(session: AuthSession, organizations: string[], at: Date): Promise<Since> {
    const userId = session.user.id;
    const since: Since = { notes: new Map(), answers: new Map() };
    const read = async (): Promise<void> => {
      for (const row of await runSql<{ organizationId: string; notesSince: Date | string; answersSince: Date | string }>(
        this.db.manager, `SELECT "organizationId" AS "organizationId", "notesSince" AS "notesSince", "answersSince" AS "answersSince"
          FROM "chat_seen_since" WHERE "userId" = :userId AND "organizationId" IN (:...organizations)`,
        { userId, organizations },
      )) {
        since.notes.set(row.organizationId, momentFrom(row.notesSince));
        since.answers.set(row.organizationId, momentFrom(row.answersSince));
      }
    };
    await read();
    const missing = organizations.filter((organizationId) => !since.notes.has(organizationId));
    if (missing.length === 0) return since;
    if (impersonated(session)) {
      for (const organizationId of missing) {
        since.notes.set(organizationId, at);
        since.answers.set(organizationId, at);
      }
      return since;
    }
    for (const organizationId of missing) {
      await runSql(this.db.manager, `INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES (:userId, :organizationId, :at, :at)
        ON CONFLICT ("userId", "organizationId") DO NOTHING`, { userId, organizationId, at });
    }
    await read();
    return since;
  }

  private async look(session: AuthSession, sharedHosts: string[], only?: FindOptionsWhere<Conversation>, ids?: readonly string[]): Promise<Seen> {
    const asOf = new Date(this.now());
    const { scopes, organizations } = await this.organizations(session, sharedHosts);
    const since = await this.sinceOf(session, organizations, asOf);
    const { chats } = await this.conversations.reachable(session, sharedHosts, only, ids);
    return { scope: resolveScopeId(session), scopes, organizations, chats, since, asOf };
  }

  /**
   * The chats that can have a row in `unseen`: the connected ones (they can wait) and the ones with an answer past what
   * was seen, with the other chats of their sessions. Who reads them is still `reachable`'s to say.
   */
  private async candidates(session: AuthSession, sharedHosts: string[]): Promise<string[]> {
    const { scopes, organizations } = await this.organizations(session, sharedHosts);
    const since = await this.sinceOf(session, organizations, new Date(this.now()));
    const within = `(c."organizationId" IN (:...scopes)${sharedHosts.length ? ` OR c."hostId" IN (:...sharedHosts)` : ""})`;
    const columns = `c."hostId" AS "hostId", c."backend" AS "backend", c."sessionKey" AS "sessionKey", ${instanceSql(`c."backend"`, `c."sessionCreatedAt"`)} AS "instance"`;
    // The sessions that wait or hold an answer, and then every chat of those sessions, since any of them can name the row.
    const found = await runSql<{ id: string }>(this.db.manager, `SELECT chat."id" AS "id" FROM (
        SELECT ${columns} FROM "conversations" c WHERE ${within} AND c."disconnectedAt" IS NULL
        UNION SELECT ${columns} FROM "conversation_messages" m JOIN "conversations" c ON c."id" = m."conversationId"
          WHERE ${within} AND m."createdAt" > :earliest AND m."role" = 'assistant' AND NOT EXISTS (SELECT 1 FROM "chat_seen" seen
            WHERE seen."userId" = :userId AND seen."hostId" = c."hostId" AND seen."backend" = c."backend" AND seen."sessionKey" = c."sessionKey"
              AND seen."instance" = ${instanceSql(`c."backend"`, `c."sessionCreatedAt"`)} AND seen."answersAt" >= m."createdAt")
      ) AS asked JOIN "conversations" chat ON chat."hostId" = asked."hostId" AND chat."backend" = asked."backend" AND chat."sessionKey" = asked."sessionKey"
        AND ${instanceSql(`chat."backend"`, `chat."sessionCreatedAt"`)} = asked."instance"`,
      { scopes, sharedHosts, userId: session.user.id, earliest: new Date(Math.min(...[...since.answers.values()].map((at) => at.getTime()))) });
    return found.map((chat) => chat.id);
  }

  private async keptFrom(chats: readonly Chat[]): Promise<Map<string, Date>> {
    const organizations = [...new Set(chats.map((chat) => chat.row.organizationId))];
    return new Map(await Promise.all(organizations.map(async (id): Promise<[string, Date]> => [id, await this.conversations.since(id)])));
  }

  /**
   * The rows: the notes' sessions, the chats' sessions joined to them, with what is unseen. `every` adds the sessions
   * with nothing unseen and the newest message of each row.
   */
  private async rows(
    session: AuthSession, seen: Seen, reading: Reading, every: boolean, q?: string, only?: NoteFilter["session"],
  ): Promise<Row[]> {
    const userId = session.user.id;
    const chatList = seen.chats.map(({ row }) => ({ id: row.id, organizationId: row.organizationId }));
    const keptFrom = await this.keptFrom(seen.chats);
    const notesSince = seen.since.notes.get(seen.scope)!;
    const [unseenNotes, unseenAnswers, allNotes, allMessages, foundNotes, foundMessages] = await Promise.all([
      noteGroups(this.notes, reading, { unseenBy: { userId, since: notesSince }, session: only }),
      chatGroups(this.db, chatList, keptFrom, { unseenBy: { userId, since: seen.since.answers } }),
      every ? noteGroups(this.notes, reading, { session: only }) : Promise.resolve([]),
      every ? chatGroups(this.db, chatList, keptFrom, {}) : Promise.resolve([]),
      every && q ? noteGroups(this.notes, reading, { q }) : Promise.resolve([]),
      every && q ? chatGroups(this.db, chatList, keptFrom, { q }) : Promise.resolve([]),
    ]);

    // One report of each host for the whole read: a session that ends meanwhile is not running by one and ended by another.
    const hosts = new Map<string, Host>(seen.chats.map(({ host }) => [host.id, host]));
    // Which session each chat is of: the one that runs under its id, or an ended one.
    const running = new Map<string, boolean>(seen.chats.map(({ row }) => [row.id, runs({ row, host: hosts.get(row.hostId)! })]));
    const waiting = new Map<string, Summary>();
    for (const { row, host } of seen.chats) {
      if (!running.get(row.id) || row.disconnectedAt) continue;
      const summary = await this.conversations.summary(row, host, true, null);
      if (summary.askKind && summary.ask) waiting.set(row.id, summary);
    }
    const unseenBy = new Map(unseenAnswers.map((group) => [group.conversationId, group]));
    const noteHostIds = [...new Set([...unseenNotes, ...allNotes, ...foundNotes].map((group) => group.hostId))].filter((id) => !hosts.has(id));
    for (let start = 0; start < noteHostIds.length; start += 400) {
      for (const host of await this.db.getRepository(Host).find({ where: { id: In(noteHostIds.slice(start, start + 400)) }, select: { id: true, organizationId: true, label: true, lastHeartbeat: true } })) {
        hosts.set(host.id, host);
      }
    }

    // The chats, and the notes of a native session, do not say when a session that is not reported ended.
    const asked = new Map<string, NoteSession>();
    const ask = ({ hostId, backend, sessionKey }: ChatRef, instance: number): void => {
      const session = { hostId, backend, sessionKey, instance };
      asked.set(noteSessionKey(session), session);
    };
    for (const { row } of seen.chats) if (!running.get(row.id)) ask(row, instanceOfChat(row));
    const isReported = (ref: ChatRef): boolean => {
      const host = hosts.get(ref.hostId);
      return host !== undefined && reported(host, ref) !== undefined;
    };
    for (const group of [...unseenNotes, ...allNotes, ...foundNotes]) if (group.backend === "native" && !isReported(group)) ask(group, group.instance);
    const ends = await noteEnds(this.notes, reading, [...asked.values()]);

    const rows = new Map<string, Row>();
    const rowOf = (ref: ChatRef, place: string, endedAt: Date | null, ended: boolean, name: string): Row | null => {
      const host = hosts.get(ref.hostId);
      if (!host) return null;
      const key = `${ref.hostId}/${ref.backend}/${ref.sessionKey}/${place}`;
      let row = rows.get(key);
      if (!row) {
        const current = ended ? undefined : reported(host, ref);
        row = {
          key, hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, hostLabel: host.label,
          name: current?.name ?? name, ended, endedAt,
          notes: 0, answers: 0, waiting: null, hasNotes: false, noteInstances: new Set(), chats: [], unseen: null, newest: null, found: null,
        };
        rows.set(key, row);
      }
      return row;
    };
    // A group of a running session made at another time than the reported one is an earlier session's, whose notes are
    // not closed yet: it is left out until the notes' heartbeat has seen the change, and comes back as an ended row.
    const earlier = (group: NoteGroup): boolean => {
      const host = hosts.get(group.hostId);
      const made = host && reported(host, group)?.createdAt;
      return !group.endedAt && group.instance !== NO_INSTANCE && made !== undefined && group.instance !== made;
    };
    /** The row of a session that is not reported, by what its notes say of its end; without any, it ended at a time nothing kept. */
    const endedRow = (ref: ChatRef, instance: number, end: NoteEnd | undefined, name: string): Row | null => {
      if (end?.endedAt === null) return rowOf(ref, "run", null, false, name);
      return end ? rowOf(ref, `end:${end.endedAt.getTime()}`, end.endedAt, true, name) : rowOf(ref, `chat:${instance}`, null, true, name);
    };
    const endOf = (ref: ChatRef, instance: number): NoteEnd | undefined => ends.get(noteSessionKey({ ...ref, instance }));
    const noteRow = (group: NoteGroup): Row | null => {
      if (earlier(group)) return null;
      if (group.backend === "native" && !isReported(group)) return endedRow(group, group.instance, endOf(group, group.instance), group.name);
      return group.endedAt ? endedRow(group, group.instance, { endedAt: group.endedAt, name: group.name }, group.name) : rowOf(group, "run", null, false, group.name);
    };
    const pointer = (group: NoteGroup): Pointer => ({ kind: "note", id: group.noteId, at: group.at, direction: group.direction });

    // The newest of all first: its name is the one a row with no report keeps.
    for (const group of [...allNotes].sort((a, b) => b.at.getTime() - a.at.getTime())) {
      const row = noteRow(group);
      if (!row) continue;
      row.hasNotes = true;
      row.noteInstances.add(group.instance);
      row.newest = later(row.newest, pointer(group));
    }
    for (const group of unseenNotes) {
      const row = noteRow(group);
      if (!row) continue;
      row.hasNotes = true;
      row.noteInstances.add(group.instance);
      row.notes += group.count;
      row.unseen = later(row.unseen, pointer(group));
    }
    for (const group of foundNotes) {
      const row = noteRow(group);
      if (row) row.found = later(row.found, pointer(group));
    }

    const messages = new Map(allMessages.map((group) => [group.conversationId, group]));
    const found = new Map(foundMessages.map((group) => [group.conversationId, group]));
    const chatPointer = (group: { messageId: string; role: "user" | "assistant"; at: Date }): Pointer =>
      ({ kind: group.role === "user" ? "prompt" : "answer", id: group.messageId, at: group.at });
    // The list of chats is newest first, so the first of a row names it.
    for (const chat of seen.chats) {
      const { row: conversation } = chat;
      const instance = instanceOfChat(conversation);
      const end = endOf(conversation, instance);
      const row = running.get(conversation.id)
        ? rowOf(conversation, "run", null, false, conversation.name)
        : endedRow(conversation, instance, end, end?.name || conversation.name);
      if (!row) continue;
      row.chats.push({ ...chat, last: messages.get(conversation.id) });
      const unseen = unseenBy.get(conversation.id);
      if (unseen) {
        row.answers += unseen.count;
        row.unseen = later(row.unseen, chatPointer(unseen));
      }
      const newest = messages.get(conversation.id);
      if (newest) row.newest = later(row.newest, chatPointer(newest));
      const match = found.get(conversation.id);
      if (match) row.found = later(row.found, chatPointer(match));
      const asking = waiting.get(conversation.id);
      if (asking) row.waiting ??= waitingOf(asking.askKind!, asking.ask!);
    }
    return [...rows.values()];
  }

  /** The words of the messages `pointers` name, as much of them as a line needs. */
  private async lines(reading: Reading, pointers: readonly Pointer[], q?: string): Promise<(pointer: Pointer | null) => ChatLine | null> {
    const noteIds = [...new Set(pointers.filter((one) => one.kind === "note").map((one) => one.id))];
    const messageIds = [...new Set(pointers.filter((one) => one.kind !== "note").map((one) => one.id))];
    const searched = q !== undefined;
    const notes = new Map((await load(this.notes, reading, noteIds, (ids) => runSql(this.db.manager,
      `SELECT "id" AS "id", ${partOf(this.db, `"text"`, searched)} AS "text", ${partOf(this.db, `"textKo"`, searched)} AS "textKo" FROM "session_notes" WHERE "id" IN (:...ids)`,
      { ids: [...ids], q, blank: BLANK }))).map(({ note }) => [note.id, note]));
    const messages = messageIds.length
      ? new Map((await runSql<{ id: string; text: string }>(this.db.manager,
        `SELECT "id" AS "id", ${partOf(this.db, `"text"`, searched)} AS "text" FROM "conversation_messages" WHERE "id" IN (:...ids)`, { ids: messageIds, q, blank: BLANK }))
        .map((message) => [message.id, message.text]))
      : new Map<string, string>();
    return (pointer) => {
      if (!pointer) return null;
      const at = pointer.at.toISOString();
      if (pointer.kind === "note") {
        const note = notes.get(pointer.id);
        return note ? { kind: "note", id: note.id, at, text: chatLineText(note.text, q), direction: pointer.direction, from: note.from, to: note.to } : null;
      }
      const text = messages.get(pointer.id);
      if (text === undefined) return null;
      return { kind: pointer.kind, id: pointer.id, at, text: chatLineText(text, q) };
    };
  }

  private unseenRow(row: Row, last: ChatLine | null): UnseenRow {
    return {
      hostId: row.hostId, backend: row.backend, sessionKey: row.sessionKey, hostLabel: row.hostLabel, name: row.name,
      ended: row.ended, endedAt: row.endedAt?.toISOString() ?? null,
      // The chats are newest first.
      chat: row.ended && !row.endedAt ? row.chats[0]?.row.id ?? null : null, notes: row.notes, answers: row.answers, waiting: row.waiting, last,
    };
  }

  /** The sessions with something unseen or that wait; `more` where there are more ended ones than are given. */
  async unseen(session: AuthSession, sharedHosts: string[] = [], locale?: NoticeLocale): Promise<{ sessions: UnseenRow[]; more: boolean; asOf: string }> {
    const seen = await this.look(session, sharedHosts, undefined, await this.candidates(session, sharedHosts));
    const reading = await this.reading(session, seen.scope, seen.asOf, locale);
    let ended = 0;
    const newest = (row: Row): { at: number; key: string } => ({ at: row.unseen?.at.getTime() ?? 0, key: row.key });
    const rows = (await this.rows(session, seen, reading, false))
      .filter((row) => row.notes + row.answers > 0 || row.waiting !== null)
      .sort((a, b) => Number(b.waiting !== null) - Number(a.waiting !== null) || newestFirst(newest(a), newest(b)))
      .filter((row) => !row.ended || (ended += 1) <= UNSEEN_ENDED);
    const line = await this.lines(reading, rows.flatMap((row) => row.unseen ?? []));
    const sessions = rows.flatMap((row) => {
      const last = line(row.unseen);
      // Its message was deleted since it was counted. The next read has what is left.
      return row.unseen && !last && !row.waiting ? [] : [this.unseenRow(row, last)];
    });
    return { sessions, more: ended > UNSEEN_ENDED, asOf: seen.asOf.toISOString() };
  }

  async sessions(
    session: AuthSession, sharedHosts: string[] = [], options: { q?: string; show?: Show; cursor?: string; locale?: NoticeLocale } = {},
  ): Promise<{ sessions: SessionRow[]; next: string | null; asOf: string }> {
    const after = options.cursor === undefined ? null : edgeOf(options.cursor);
    const q = options.q?.trim() || undefined;
    const show = options.show ?? "all";
    const seen = await this.look(session, sharedHosts);
    const reading = await this.reading(session, seen.scope, seen.asOf, options.locale);
    const typed = q?.toLowerCase();
    const listed = (await this.rows(session, seen, reading, true, q)).filter((row) => {
      if (show === "new" && row.notes + row.answers === 0 && row.waiting === null) return false;
      if (show === "ai" && row.chats.length === 0) return false;
      if (show === "notes" && !row.hasNotes) return false;
      return !typed || row.found !== null || row.name.toLowerCase().includes(typed) || row.hostLabel.toLowerCase().includes(typed);
    });
    const ordered = listed.map((row) => ({ row, ...position(row) })).sort(newestFirst);
    // Every waiting row is on the first page; the pages after it walk the others.
    const waiting = after ? [] : ordered.filter(({ row }) => row.waiting !== null);
    const others = ordered.filter(({ row }) => row.waiting === null).filter((entry) => !after || newestFirst(after, entry) < 0);
    const page = others.slice(0, Math.max(0, SESSIONS_PAGE - waiting.length));
    const next = others.length > page.length ? cursorOf(page.at(-1) ?? FIRST) : null;
    const rows = [...waiting, ...page].map(({ row }) => row);
    return { sessions: await this.sessionRows(reading, rows, q), next, asOf: seen.asOf.toISOString() };
  }

  private async sessionRows(reading: Reading, rows: readonly Row[], q?: string): Promise<SessionRow[]> {
    const line = await this.lines(reading, rows.flatMap((row) => row.newest ?? []));
    const found = await this.lines(reading, rows.flatMap((row) => row.found ?? []), q);
    const undelivered = await this.conversations.undelivered(rows.flatMap((row) => row.chats.map((chat) => chat.row)));
    const sessions: SessionRow[] = [];
    for (const row of rows) {
      const match = found(row.found);
      sessions.push({
        ...this.unseenRow(row, line(row.newest)),
        ...(match ? { found: match } : {}),
        conversations: await this.summaries(row.chats, undelivered),
      });
    }
    return sessions;
  }

  /** The row of the session a caller names, running or ended; null while it has nothing. 404 where nothing of it can be read. */
  private async one(session: AuthSession, sharedHosts: string[], name: SessionName, locale?: NoticeLocale): Promise<{ row: Row | null; seen: Seen; reading: Reading }> {
    const missing = new AppException("CHAT_SESSION_NOT_FOUND", "Session not found", 404);
    let ref: ChatRef;
    if ("chat" in name) {
      const found = await this.db.getRepository(Conversation).findOneBy({ id: name.chat });
      if (!found) throw missing;
      ref = { hostId: found.hostId, backend: found.backend, sessionKey: found.sessionKey };
    } else {
      ref = { hostId: name.hostId, backend: name.backend, sessionKey: name.sessionKey };
      // Notes are read on a host of the active organization; a chat wherever the list of chats reaches.
      const readable = await this.db.getRepository(Host).existsBy({ id: ref.hostId, organizationId: resolveScopeId(session) })
        || (await this.conversations.reachable(session, sharedHosts, ref)).chats.length > 0;
      if (!readable) throw missing;
    }
    const seen = await this.look(session, sharedHosts, ref);
    const reading = await this.reading(session, seen.scope, seen.asOf, locale);
    let endedAt = "chat" in name ? null : name.endedAt ?? null;
    if ("chat" in name) {
      const chat = seen.chats.find(({ row }) => row.id === name.chat);
      if (!chat) throw missing;
      // The notes to read beside it are those of the same session: the running one, or the one that ended.
      if (!runs(chat)) {
        const session = { ...ref, instance: instanceOfChat(chat.row) };
        endedAt = (await noteEnds(this.notes, reading, [session])).get(noteSessionKey(session))?.endedAt ?? null;
      }
    }
    const place = endedAt ? `end:${endedAt.getTime()}` : "run";
    const rows = await this.rows(session, seen, reading, true, undefined, { ...ref, endedAt });
    const row = "chat" in name
      ? rows.find((candidate) => candidate.chats.some((chat) => chat.row.id === name.chat))
      // Everything of a native id is in its one row, running or ended.
      : rows.find((candidate) => ref.backend === "native" || candidate.key === `${ref.hostId}/${ref.backend}/${ref.sessionKey}/${place}`);
    return { row: row ?? null, seen, reading };
  }

  /** The one row of a session, as the list gives it. */
  async session(
    session: AuthSession, sharedHosts: string[], name: SessionName, options: { locale?: NoticeLocale } = {},
  ): Promise<{ session: SessionRow | null; asOf: string }> {
    const { row, seen, reading } = await this.one(session, sharedHosts, name, options.locale);
    return { session: row ? (await this.sessionRows(reading, [row]))[0]! : null, asOf: seen.asOf.toISOString() };
  }

  /** The chats of a row with what the rows' read already holds of their newest messages. */
  private async summaries(chats: readonly Chat[], undelivered: ReadonlyMap<string, number>): Promise<Summary[]> {
    return Promise.all(chats.map(({ row, host, last }) => {
      const known: Last | null = last ? { id: last.messageId, role: last.role, createdAt: last.at, conversationId: row.id } : null;
      return this.conversations.summary(row, host, false, known, undelivered.get(row.id));
    }));
  }

  /** A time a screen showed: never ahead of the server's clock. */
  private moment(at: Date): Date {
    return new Date(Math.min(at.getTime(), this.now()));
  }

  /** Moves one time of one session's mark forward, in one statement, whoever else writes; whether it moved. */
  private async mark(userId: string, ref: ChatRef, instance: number, column: "notesAt" | "answersAt", at: Date): Promise<boolean> {
    const moved = await runSql(this.db.manager,
      `INSERT INTO "chat_seen" ("userId", "hostId", "backend", "sessionKey", "instance", "${column}") VALUES (:userId, :hostId, :backend, :sessionKey, :instance, :at)
        ON CONFLICT ("userId", "hostId", "backend", "sessionKey", "instance") DO UPDATE SET "${column}" = excluded."${column}"
        WHERE "chat_seen"."${column}" IS NULL OR "chat_seen"."${column}" < excluded."${column}"
        RETURNING "instance"`,
      { userId, hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, instance, at });
    return moved.length > 0;
  }

  /**
   * The person saw a session's notes and answers, each up to its own time; one time is about both. ⚠ ONLY WHAT THE LIST
   * SHOWS THEM IS MARKED: the row is found as the list makes it, so the notes' time moves for the sessions whose notes
   * are in it (none under another organization) and the answers' time for those of its chats. Nothing there with a
   * message: nothing is written.
   *
   * `seenAt` is how far the whole row is seen, notes and answers: later than what was given where all of it had a later
   * time already, and earlier where the kind that was not given is behind.
   */
  async see(session: AuthSession, sharedHosts: string[], name: SessionName, upTo: Date | SeenTimes): Promise<{ seenAt: string }> {
    assertOwnEyes(session);
    const { row, seen } = await this.one(session, sharedHosts, name);
    const userId = session.user.id;
    const given = upTo instanceof Date ? { notesAt: upTo, answersAt: upTo } : upTo;
    const answered = new Set(row?.chats.filter((chat) => chat.last).map((chat) => instanceOfChat(chat.row)));
    const marks = [
      ...[...row?.noteInstances ?? []].map((instance) => ({ instance, column: "notesAt" as const })),
      ...[...answered].map((instance) => ({ instance, column: "answersAt" as const })),
    ];
    let moved = false;
    for (const { instance, column } of marks) {
      const at = given[column];
      if (at) moved = await this.mark(userId, row!, instance, column, this.moment(at)) || moved;
    }
    if (moved) this.events.publishChatSeen(userId);
    if (!row || marks.length === 0) {
      const times = [given.notesAt, given.answersAt].flatMap((at) => (at ? [this.moment(at).getTime()] : []));
      return { seenAt: new Date(Math.min(...times)).toISOString() };
    }
    const stored = new Map((await this.db.getRepository(ChatSeen).findBy({
      userId, hostId: row.hostId, backend: row.backend, sessionKey: row.sessionKey, instance: In(marks.map(({ instance }) => instance)),
    })).map((mark) => [mark.instance, mark]));
    // Without a mark, or with one the cleanup removed in between, all is seen up to where counting began.
    const began = {
      notesAt: seen.since.notes.get(seen.scope)!,
      answersAt: new Date(Math.min(...[...seen.since.answers.values()].map((at) => at.getTime()))),
    };
    const times = marks.map(({ instance, column }) => (stored.get(instance)?.[column] ?? began[column]).getTime());
    return { seenAt: new Date(Math.min(...times)).toISOString() };
  }

  /**
   * The person saw everything up to `at` that their list holds. ⚠ WHAT WAS NOT LISTED IS NOT SEEN: the notes' time
   * moves for the active organization alone, whose notes the list has, and the answers' time for the organizations read
   * whole; a chat of a shared host is marked by its session, since its organization has hosts that are not shared.
   */
  async seeAll(session: AuthSession, sharedHosts: string[], at: Date): Promise<{ since: string }> {
    assertOwnEyes(session);
    const userId = session.user.id;
    const seen = await this.look(session, sharedHosts);
    const moment = this.moment(at);
    let moved = false;
    const forward = async (organizationId: string, column: "notesSince" | "answersSince"): Promise<void> => {
      // An upsert, not an update: TypeORM answers an update on PostgreSQL with another shape than on SQLite.
      const changed = await runSql(this.db.manager,
        `INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES (:userId, :organizationId, :at, :at)
          ON CONFLICT ("userId", "organizationId") DO UPDATE SET "${column}" = excluded."${column}" WHERE "chat_seen_since"."${column}" < excluded."${column}"
          RETURNING "userId"`, { userId, organizationId, at: moment });
      moved ||= changed.length > 0;
    };
    await forward(seen.scope, "notesSince");
    for (const organizationId of seen.scopes) await forward(organizationId, "answersSince");
    const shared = seen.chats.filter((chat) => !seen.scopes.includes(chat.row.organizationId));
    const written = new Set((await chatGroups(this.db, shared.map(({ row }) => ({ id: row.id, organizationId: row.organizationId })), await this.keptFrom(shared), {}))
      .map((group) => group.conversationId));
    for (const { row } of shared) {
      if (written.has(row.id)) moved = await this.mark(userId, row, instanceOfChat(row), "answersAt", moment) || moved;
    }
    if (moved) this.events.publishChatSeen(userId);
    const stored = (await this.sinceOf(session, [seen.scope], moment)).notes.get(seen.scope)!;
    return { since: stored.toISOString() };
  }
}
