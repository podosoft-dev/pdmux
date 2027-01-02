import { NOTE_LIMITS, cleanNoteText, cutText, noteTextProblem, type NoteKind, type NoteSenderKind } from "@pdmux/core";
import type { LocalNoteReceiver, MuxSession } from "@pdmux/protocol";
import { createHash } from "node:crypto";
import { And, Equal, In, IsNull, LessThan, LessThanOrEqual, Like, MoreThan, Not, Or, type FindOptionsWhere, type Repository } from "typeorm";

import { isUniqueViolation } from "../automation/automation-slots";
import { AppException } from "../common/app-exception";
import { wellFormed } from "../common/text-cut";
import { sessionKeyOf } from "../automation/session-dispatch.service";
import { endedUnlessListed } from "../automation/listed-sessions";
import { anotherSession, creationTime } from "../automation/same-session";
import { ConversationRequest } from "../conversations/conversation-request.entity";
import { ProductLogger } from "../logging/product-logger";
import type { NoticeLocale } from "../notifications/notice-copy";
import { endedSince, readExchange, readExchanges, readHistory, type ExchangeAsked, type ExchangePage, type ExchangesPage, type HistoryOptions, type HistoryPage } from "./note-exchange";
import { deliverableAt, endDelivery, keptSince } from "./note-lifetime";
import { readSent, receiverOf, replyTo, type ReceiverHost, type SentNote } from "./note-sent";
import { sessionOfSenderKey, sessionSenderKey, type NoteSessionRef } from "./note-session";
import { SessionNote, SessionNoteMute, type NoteReader } from "./session-note.entity";

export type { NoteSessionRef } from "./note-session";

/** Who sends a note. The server sets it from the caller; nothing a sender writes can change it. */
export interface NoteSender {
  kind: NoteSenderKind;
  /** What the rate limit counts by; null for pdmux, which is not limited. */
  key: string | null;
  name: string;
  /** A session's own name, without the host that `name` adds. */
  sessionName?: string;
  sessionCreatedAt?: number | null;
  /** A session its host's last report does not name: it is newer than that report. */
  unreported?: boolean;
}

interface SendOptions {
  kind?: NoteKind;
  dedupeKey?: string;
  about?: string;
  textKo?: string | null;
  /** Given by `sendOnce` alone. */
  requestId?: string;
}

export interface NoteView {
  id: string;
  from: { kind: NoteSenderKind; name: string };
  kind: NoteKind;
  text: string;
  createdAt: string;
  read: boolean;
}

export interface NoteListResult {
  notes: NoteView[];
  /** Unread live notes of the session, listed or not. */
  unread: number;
  /** When the newest of them arrived; absent with none. */
  newestAt?: string;
  /** Notes the filter matched beyond `notes`. */
  more: number;
}

/** A session's unread count, for the screens. */
export interface NoteCount extends NoteSessionRef {
  unread: number;
  muted: boolean;
}

/** How long the number of a send is known: as long as a prompt's (`conversations/actions.ts`). */
const REQUEST_KEPT_MS = 86_400_000;
const requestKey = (requestId: string): string => `note:${requestId.toLowerCase()}`;
const duplicate = (): AppException => new AppException("NOTE_DUPLICATE", "A note with this request id was left already.", 409);

/** What the service reads of a host. */
export interface NoteHost extends ReceiverHost {
  id: string;
  lastHeartbeat: { sessions?: MuxSession[] } | null;
}

export interface NoteHosts {
  /** The scoped lookup (404 out of scope). */
  get(organizationId: string, hostId: string): Promise<NoteHost>;
  /** The organization's hosts in the order people see them; with `label`, the one of that name. */
  reported(organizationId: string, label?: string): Promise<NoteHost[]>;
}

/** A session a note can be left for (`targets`). */
export interface NoteTarget extends NoteSessionRef {
  /** On one line and cleaned, as a note's sender is named; the session's id when nothing is left. */
  name: string;
  hostLabel: string;
}

export interface NoteEvents {
  publishNotesChanged(scopeId: string): void;
}

/** Days an organization keeps notes for people (`sessionNoteRetentionDays`); 0 keeps none past their delivery. */
export type NoteRetention = (organizationId: string) => Promise<number>;

export const NOTES_SWEEP_JOB = "pdmux.notes.sweep";

/**
 * The text every send to one session takes its PostgreSQL advisory lock by. ⚠ SAFE FOR ANY TEXT:
 * a session key comes from a host's report, and Postgres refuses a text parameter holding a NUL
 * (or half of a character). `wellFormed` replaces both; two keys that then read alike only wait
 * for each other.
 */
export function noteLockKey(organizationId: string, ref: NoteSessionRef): string {
  return wellFormed(`notes|${organizationId}|${ref.hostId}|${ref.backend}|${ref.sessionKey}`);
}

/** A name on one line, cleaned like a note's text, at most as long as its column; empty when nothing is left. */
function nameLine(name: string): string {
  return cutText(cleanNoteText(name).replace(/\n/g, " "), 255);
}

/** Only tmux reuses an id. An older agent knows just the id. */
function tmuxTime(session: MuxSession | undefined): number | null {
  return session && session.backend !== "native" ? creationTime(session) : null;
}

function reportedSession(host: NoteHost, ref: NoteSessionRef): MuxSession | undefined {
  return host.lastHeartbeat?.sessions?.find((session) => sessionKeyOf(session, ref.backend) === ref.sessionKey);
}

/** The stored report is visible before noteHeartbeat has finished closing the old exchange. */
function sameTime(time: number | null, side: "sessionCreatedAt" | "senderSessionCreatedAt" = "sessionCreatedAt"): FindOptionsWhere<SessionNote> {
  return time === null ? {} : { [side]: Or(IsNull(), Equal(time)) };
}

/**
 * The room the kinds of sender a program or pdmux sends as have among a session's notes
 * (`NOTE_LIMITS`); past it their oldest goes. `perSender`: one sender keeps its own newest
 * `NOTE_LIMITS.perSender` first. People have their own room, kept by `personPlace`.
 */
const NOTE_ROOMS: readonly { kinds: readonly NoteSenderKind[]; size: number; perSender: boolean }[] = [
  { kinds: ["session", "run"], size: NOTE_LIMITS.fromPrograms, perSender: true },
  { kinds: ["pdmux"], size: NOTE_LIMITS.fromPdmux, perSender: false },
];

/** A row whose words are gone, in every language it had; what is left is a place in a sender's limit. */
const WITHOUT_TEXT = { text: "", textKo: null };

/**
 * The organizations that have notes. ⚠ NOT `SELECT DISTINCT`: that reads every kept note, each minute.
 * This steps from one organization to the next in `IDX_session_notes_history`.
 */
const NOTE_SCOPES = `
  WITH RECURSIVE scopes("organizationId") AS (
    SELECT MIN("organizationId") FROM "session_notes"
    UNION ALL
    SELECT (SELECT MIN(note."organizationId") FROM "session_notes" note WHERE note."organizationId" > scopes."organizationId") FROM scopes WHERE scopes."organizationId" IS NOT NULL
  ) SELECT "organizationId" FROM scopes WHERE "organizationId" IS NOT NULL`;

/**
 * The hosts with a note of an organization they are not in. The first and the last organization of a
 * host's notes say so, two steps in `IDX_session_notes_host`, where a join would read every note.
 */
const HOSTS_WITH_OTHERS_NOTES = `
  SELECT host."id" AS "id", host."organizationId" AS "organizationId" FROM "hosts" host
  WHERE host."organizationId" <> (SELECT MIN(note."organizationId") FROM "session_notes" note WHERE note."hostId" = host."id")
     OR host."organizationId" <> (SELECT MAX(note."organizationId") FROM "session_notes" note WHERE note."hostId" = host."id")`;

/**
 * The start of an overlap note's `dedupeKey` that names the session it is about, so the next
 * overlap with that session finds it. A hash: the key column holds 200 characters, and a
 * session's own key can be 64. Hex, so a `LIKE` on it has no wildcard in it.
 */
function aboutTag(about: string): string {
  return `about:${createHash("sha256").update(wellFormed(about)).digest("hex").slice(0, 32)}|`;
}

/**
 * Session notes (`docs/SESSION-NOTES.md`): short text a session, a run, a person or pdmux
 * leaves for a session. The program there reads it with `pdmux-agent note list`.
 *
 * ⚠ NOTHING HERE TOUCHES A TERMINAL OR A LEASE. A note is a row: sending one types nothing,
 * moves no session's "a person typed" time and ends no workflow's hold on the session. That
 * is the point of notes, and `[TC-PDCOORD-071]` pins it.
 *
 * ⚠ THE TEXT IS NEVER LOGGED. No log line here, and no error a caller can trigger, carries a
 * note's text; the audit records sender, target, kind and length.
 *
 * ⚠ WHAT A SESSION RECEIVES AND WHAT PEOPLE READ ARE TWO LIVES OF ONE ROW (`note-lifetime.ts`).
 * A note that is pushed out, a day old, or whose session ended stops being delivered and stays
 * for people until the organization's retention is over.
 */
export class SessionNotesService {
  private readonly logger = new ProductLogger(SessionNotesService.name);

  constructor(
    private readonly notes: Repository<SessionNote>,
    private readonly mutes: Repository<SessionNoteMute>,
    private readonly hosts: NoteHosts,
    private readonly events: NoteEvents,
    private readonly retentionDays: NoteRetention,
    private readonly now: () => number = Date.now,
  ) {
    this.sweptAt = this.now();
  }

  /** Up to when this process has told the screens about notes that ran out (`sweep`). */
  private sweptAt: number;

  /**
   * Sends to one session in this process, one after another (`serial`). The PostgreSQL lock
   * covers other processes; this covers SQLite, which has no such lock.
   */
  private readonly sending = new Map<string, Promise<void>>();

  /**
   * Leaves a note for a running session of the organization. Refused when the session is not
   * in its host's last report, when a person turned its notes off, when the text breaks the
   * note rules, when this sender left `NOTE_LIMITS.perSender` notes for it in the window, or
   * when it is a person's and the session holds `NOTE_LIMITS.fromPeople` notes from other
   * people. Each kind of sender has its own room (`keepRoom`, `personPlace`), so no kind pushes
   * out another kind's notes, and the note being sent is never the one pushed out. An overlap
   * note about a session another one already has is updated, not added (`overlap`). A note
   * lives a day.
   *
   * ⚠ A NOTE PUSHED OUT OR REPLACED STILL COUNTS FOR ITS SENDER'S LIMIT. Its delivery ends and its
   * row stays at least until its window has passed: deleted at once, a person whose fourth note
   * replaces their oldest would never reach the limit, and a session pushed out by others could
   * send again at once. A note to an EARLIER session with the same id counts for nothing.
   *
   * ⚠ THE COUNT AND THE WRITE ARE ONE STEP PER SESSION. Counted and then written without a
   * lock, parallel sends all passed the count (30 of 30 against a limit of 10). Every send to
   * one session runs after the one before it: in this process by `serial`, and across processes
   * (the API and the worker) in a transaction that first takes the session's advisory lock on
   * PostgreSQL, as the engine's subject lock does.
   */
  async send(organizationId: string, to: NoteSessionRef, from: NoteSender, raw: string, options: SendOptions = {}): Promise<NoteView> {
    const text = cleanNoteText(raw);
    const problem = noteTextProblem(text);
    if (problem) throw new AppException(problem.code, problem.message, 400);
    const textKo = options.textKo ? cutText(cleanNoteText(options.textKo), NOTE_LIMITS.text) : null;
    const host = await this.hosts.get(organizationId, to.hostId);
    const target = this.receiver(host, to, await this.isMuted(to, host));
    if (target instanceof AppException) throw target;
    // Read before the lock: inside it, every send would hold two database connections.
    const days = await this.retentionDays(organizationId);
    const key = noteLockKey(organizationId, to);
    const dedupeKey = options.about !== undefined && options.dedupeKey !== undefined ? `${aboutTag(options.about)}${options.dedupeKey}` : (options.dedupeKey ?? null);
    const outcome = await this.serial(key, () => this.locked(key, async (notes): Promise<{ row: SessionNote; changed: boolean }> => {
      if (options.requestId !== undefined) await this.refuseUsed(notes, options.requestId);
      const now = this.now();
      const sessionCreatedAt = tmuxTime(target);
      if (from.key !== null) {
        const recent = await notes.count({
          where: {
            ...this.ofRunning(to), ...sameTime(sessionCreatedAt), senderKey: from.key,
            ...sameTime(from.sessionCreatedAt ?? null, "senderSessionCreatedAt"),
            createdAt: MoreThan(new Date(now - NOTE_LIMITS.windowSec * 1000)),
          },
        });
        if (recent >= NOTE_LIMITS.perSender) {
          throw new AppException("NOTE_RATE_LIMITED", `One sender may leave at most ${NOTE_LIMITS.perSender} notes for a session in ${NOTE_LIMITS.windowSec / 60} minutes.`, 429);
        }
      }
      const fresh = { text, textKo, dedupeKey, createdAt: new Date(now), readAt: null, readBy: null, expiresAt: new Date(now + NOTE_LIMITS.ttlSec * 1000) };
      const live = { ...this.received(to, now), ...sameTime(sessionCreatedAt) };
      if (options.about !== undefined && from.kind === "pdmux") {
        const updated = await this.overlap(notes, to, live, options.about, fresh, now, days);
        if (updated) return updated;
      }
      const replaced = from.kind === "person" ? await this.personPlace(notes, live, from) : null;
      const row = notes.create({
        organizationId,
        ...to,
        sessionName: nameLine(target.name) || null,
        sessionCreatedAt,
        senderKind: from.kind,
        senderKey: from.key,
        senderName: nameLine(from.name) || "?",
        senderSessionName: nameLine(from.sessionName ?? "") || null,
        senderSessionCreatedAt: from.sessionCreatedAt ?? null,
        senderUnreported: from.unreported ? true : null,
        kind: options.kind ?? "text",
        wakesByDefault: true,
        ...fresh,
      });
      if (options.requestId !== undefined) {
        await notes.manager.getRepository(ConversationRequest).insert({ key: requestKey(options.requestId), until: now + REQUEST_KEPT_MS });
      }
      const stored = await notes.save(row).catch((error: unknown) => this.giveBack(notes, options.requestId, error));
      if (replaced) await this.pushOut(notes, [replaced], now, days);
      else await this.keepRoom(notes, live, from, now, stored.id, days);
      return { row: stored, changed: true };
    }));
    if (outcome.changed) this.events.publishNotesChanged(organizationId);
    return this.view(outcome.row);
  }

  /**
   * `send` with the sender's own number for the note, which is taken once: a sender whose answer was lost sends the same
   * number again and learns the truth, `NOTE_DUPLICATE` where the note is stored, whatever else a second one would be refused
   * for by now. ⚠ THE NUMBER IS KEPT ONLY WITH THE NOTE (`giveBack`), and a second try waits for a first one that is still being
   * saved. A refusal uses no number up.
   */
  async sendOnce(organizationId: string, to: NoteSessionRef, from: NoteSender, raw: string, requestId: string): Promise<NoteView> {
    await this.notes.manager.getRepository(ConversationRequest).delete({ until: LessThan(this.now()) });
    try {
      return await this.send(organizationId, to, from, raw, { requestId });
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicate();
      if (error instanceof AppException) {
        // The first one is stored: it can be the very reason why this one is refused.
        const key = noteLockKey(organizationId, to);
        await this.serial(key, () => this.locked(key, (notes) => this.refuseUsed(notes, requestId)));
      }
      throw error;
    }
  }

  /**
   * A note that could not be stored leaves its number free, or the next try would hear that it was left. PostgreSQL does
   * that by itself, with the rest of the transaction, in which nothing more can be written by now.
   */
  private async giveBack(notes: Repository<SessionNote>, requestId: string | undefined, error: unknown): Promise<never> {
    if (requestId !== undefined && !this.transactional) await notes.manager.getRepository(ConversationRequest).delete({ key: requestKey(requestId) });
    throw error;
  }

  private async refuseUsed(notes: Repository<SessionNote>, requestId: string): Promise<void> {
    if (await notes.manager.getRepository(ConversationRequest).existsBy({ key: requestKey(requestId) })) throw duplicate();
  }

  /**
   * The notes of the session that runs under this id NOW, the ones it can no longer receive
   * included: what a sender's limit and an ack go by. Never an earlier session's.
   */
  private ofRunning(ref: NoteSessionRef): FindOptionsWhere<SessionNote> {
    return { hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, sessionEndedAt: IsNull() };
  }

  /** The notes a session can still receive. ⚠ EVERY QUERY OF WHAT IT HOLDS STARTS HERE, and so does every count. */
  private received(ref: NoteSessionRef, now: number): FindOptionsWhere<SessionNote> {
    return { ...this.ofRunning(ref), ...deliverableAt(now) };
  }

  /** Preserve the empty result for a session outside the caller's organization. */
  private async current(organizationId: string, ref: NoteSessionRef, side?: "senderSessionCreatedAt"): Promise<FindOptionsWhere<SessionNote>> {
    if (ref.backend !== "tmux") return {};
    try {
      return sameTime(tmuxTime(reportedSession(await this.hosts.get(organizationId, ref.hostId), ref)), side);
    } catch (error) {
      if (error instanceof AppException && error.code === "HOST_NOT_FOUND") return { hostId: In([]) };
      throw error;
    }
  }

  /** Runs `work` after every earlier `serial` call with the same key in this process has settled. */
  private async serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.sending.get(key) ?? Promise.resolve();
    const run = before.then(work);
    const settled = run.then(() => undefined, () => undefined);
    this.sending.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.sending.get(key) === settled) this.sending.delete(key);
    }
  }

  /** Whether what `locked` runs is one transaction. */
  private get transactional(): boolean {
    return this.notes.manager.connection.options.type === "postgres";
  }

  /** `work` with the notes table: on PostgreSQL in a transaction that holds the advisory lock `key` until it commits. */
  private async locked<T>(key: string, work: (notes: Repository<SessionNote>) => Promise<T>): Promise<T> {
    const manager = this.notes.manager;
    if (!this.transactional) return work(this.notes);
    return manager.transaction(async (transaction) => {
      await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
      return work(transaction.getRepository(SessionNote));
    });
  }

  /**
   * pdmux's note when two claims start to overlap: one for the session whose claim was there
   * first, one per session it overlaps (`about`, that session's owner key), updated in place by
   * the next overlap with the same session (`overlap`). `shape` is what the overlap is. Quiet when
   * that session has notes off, is gone, or already has this note: the claim answer and the
   * notification still say it.
   *
   * The session receives `text`. `textKo` is the same notice for people who read it on a Korean
   * screen, or null when they read `text` too.
   */
  async leaveOverlap(organizationId: string, to: NoteSessionRef, text: string, shape: string, about: string, textKo: string | null = null): Promise<void> {
    try {
      await this.send(organizationId, to, { kind: "pdmux", key: null, name: "pdmux" }, cutText(text, NOTE_LIMITS.text), { kind: "overlap", dedupeKey: shape, about, textKo });
    } catch (error) {
      // A refusal (notes off, session gone) is expected; anything else is worth a line, by name only.
      if (!(error instanceof AppException)) this.logger.warn(`Overlap note failed host=${to.hostId}: ${error instanceof Error ? error.name : "unknown"}`);
    }
  }

  /**
   * The session's live notes in the order they came, at most `limit` (0: the count alone). A
   * session works through them from the oldest; a person (`newest`) sees the newest, and `more`
   * then counts the older ones not listed.
   */
  async list(organizationId: string, ref: NoteSessionRef, options: { unreadOnly?: boolean; limit?: number; newest?: boolean } = {}): Promise<NoteListResult> {
    const limit = Math.min(Math.max(options.limit ?? NOTE_LIMITS.list, 0), NOTE_LIMITS.list);
    const live = { organizationId, ...this.received(ref, this.now()), ...await this.current(organizationId, ref) };
    // One read for the count and the newest one's time (a session holds at most the rooms' fifty): read apart, a
    // note between the two gives a time with no count, and the hook would take it for one it has told.
    const waiting = await this.notes.find({ where: { ...live, readAt: IsNull() }, select: { id: true, createdAt: true }, order: { createdAt: "DESC" } });
    const unread = waiting.length;
    const where = options.unreadOnly ? { ...live, readAt: IsNull() } : live;
    const matched = options.unreadOnly ? unread : await this.notes.count({ where });
    // `take: 0` is a LIMIT 0 to TypeORM: the counts alone, as the hook asks.
    const rows = await this.notes.find({ where, order: options.newest ? { createdAt: "DESC", id: "DESC" } : { createdAt: "ASC", id: "ASC" }, take: limit });
    if (options.newest) rows.reverse();
    const newest = waiting[0];
    return { notes: rows.map((row) => this.view(row)), unread, ...(newest ? { newestAt: newest.createdAt.toISOString() } : {}), more: Math.max(0, matched - rows.length) };
  }

  /** What a person sees of a session of the organization: its notes and whether it takes new ones. */
  async read(organizationId: string, ref: NoteSessionRef, options: { unreadOnly?: boolean; newest?: boolean } = {}): Promise<Omit<NoteListResult, "newestAt"> & { accepting: boolean }> {
    const host = await this.hosts.get(organizationId, ref.hostId);
    const { notes, unread, more } = await this.list(organizationId, ref, options);
    return { notes, unread, more, accepting: !(await this.isMuted(ref, host)) };
  }

  /**
   * Marks the session's notes among `ids` read; returns how many it marked. One pushed out after
   * the session printed it is marked too: it was read. An earlier session's never is.
   *
   * ⚠ `by` IS "person" UNLESS THE SESSION ITSELF ASKS (`notes-local.ts`): people are told "the
   * session read it" by this, so a caller that says nothing must not say that.
   */
  async ack(organizationId: string, ref: NoteSessionRef, ids: readonly string[], by: NoteReader = "person"): Promise<number> {
    if (ids.length === 0) return 0;
    const result = await this.notes.update({ organizationId, ...this.ofRunning(ref), ...await this.current(organizationId, ref), id: In([...ids]), readAt: IsNull() }, { readAt: new Date(this.now()), readBy: by });
    const marked = result.affected ?? 0;
    if (marked > 0) this.events.publishNotesChanged(organizationId);
    return marked;
  }

  /** A person marks every unread live note of a session read, the ones a list did not show included. */
  async ackAll(organizationId: string, ref: NoteSessionRef): Promise<number> {
    const now = this.now();
    const result = await this.notes.update({ organizationId, ...this.received(ref, now), ...await this.current(organizationId, ref), readAt: IsNull() }, { readAt: new Date(now), readBy: "person" });
    const marked = result.affected ?? 0;
    if (marked > 0) this.events.publishNotesChanged(organizationId);
    return marked;
  }

  /** Turns a session's notes on or off. Off keeps the notes it has and refuses new ones. */
  async setAccepting(organizationId: string, ref: NoteSessionRef, accepting: boolean): Promise<void> {
    const host = await this.hosts.get(organizationId, ref.hostId);
    if (accepting) {
      await this.mutes.delete({ ...ref });
    } else {
      const sessionCreatedAt = tmuxTime(reportedSession(host, ref));
      await this.mutes.upsert({ ...ref, organizationId, createdAt: new Date(this.now()), sessionCreatedAt }, ["hostId", "backend", "sessionKey"]);
    }
    this.events.publishNotesChanged(organizationId);
  }

  /** Every session of the organization with a live note or notes turned off. */
  async counts(organizationId: string): Promise<NoteCount[]> {
    const rows = await this.notes.find({
      where: { organizationId, ...deliverableAt(this.now()) },
      select: { hostId: true, backend: true, sessionKey: true, readAt: true },
    });
    const muted = await this.mutes.find({ where: { organizationId } });
    const counts = new Map<string, NoteCount>();
    const entry = (ref: NoteSessionRef): NoteCount => {
      const key = `${ref.hostId}/${ref.backend}/${ref.sessionKey}`;
      let found = counts.get(key);
      if (!found) {
        found = { hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, unread: 0, muted: false };
        counts.set(key, found);
      }
      return found;
    };
    for (const row of rows) if (row.readAt === null) entry(row).unread += 1;
    for (const row of muted) entry(row).muted = true;
    return [...counts.values()];
  }

  /** Who a session is when it sends: its name in its host's last report, and the host. */
  async sessionSender(organizationId: string, ref: NoteSessionRef): Promise<NoteSender> {
    const host = await this.hosts.get(organizationId, ref.hostId);
    const session = reportedSession(host, ref);
    const name = session?.name || ref.sessionKey;
    return { kind: "session", key: sessionSenderKey(ref), name: `${name} (${host.label})`, sessionName: name, ...(session ? { sessionCreatedAt: tmuxTime(session) } : { unreported: true }) };
  }

  /** Whether a person turned the session's notes off. */
  async isMuted(ref: NoteSessionRef, host?: NoteHost): Promise<boolean> {
    const mute = await this.mutes.findOneBy({ ...ref });
    return mute !== null && (!host || !anotherSession(mute.sessionCreatedAt, tmuxTime(reportedSession(host, ref))));
  }

  /**
   * A session's exchange for people: the notes it received and the ones it sent, newest first. The
   * session that runs under the id now, the earlier one that ended at `endedAt`, or the one that had
   * the id at `at`, which may have ended since: what a reader asks who opened it while it ran.
   */
  async exchange(organizationId: string, ref: NoteSessionRef, options: ExchangeAsked & { endedAt?: Date; at?: Date; locale?: NoticeLocale; reader?: string } = {}): Promise<ExchangePage> {
    await this.hosts.get(organizationId, ref.hostId);
    const now = this.now();
    const endedAt = options.endedAt ?? (options.at ? await endedSince(this.notes, organizationId, ref, options.at) : null);
    return readExchange(this.notes, { organizationId, now, retentionDays: await this.retentionDays(organizationId), locale: options.locale, reader: options.reader }, { ...ref, endedAt }, options);
  }

  /**
   * The session a note for `to` would go to, as its host last reported it, for its sender's eyes; null
   * when no note can be left there, which `send` then says why.
   */
  async receiverNow(organizationId: string, to: NoteSessionRef, connected: (hostId: string) => boolean): Promise<LocalNoteReceiver | null> {
    const host = await this.hosts.get(organizationId, to.hostId);
    const session = this.receiver(host, to, await this.isMuted(to, host));
    if (session instanceof AppException) return null;
    return receiverOf(host, session, { name: nameLine(session.name) || to.sessionKey, hostLabel: nameLine(host.label) }, connected(host.id));
  }

  /** What became of the notes a running session sent, the newest first or the ones `ids` names. Never another sender's. */
  async sent(organizationId: string, sender: NoteSessionRef, ids: readonly string[] | undefined, limit: number): Promise<{ notes: SentNote[]; more: number }> {
    const found = await readSent(this.notes, { organizationId, now: this.now() }, sender, ids, limit, await this.current(organizationId, sender, "senderSessionCreatedAt"));
    return { ...found, notes: found.notes.map((note) => ({ ...note, toName: nameLine(note.toName) || "?", toHost: nameLine(note.toHost) })) };
  }

  /** The running session that left `noteId` for `receiver`, for a reply; refused when there is none. */
  async replyTarget(organizationId: string, receiver: NoteSessionRef, noteId: string): Promise<NoteSessionRef> {
    return replyTo(this.notes, organizationId, receiver, noteId, async (ref) =>
      tmuxTime(reportedSession(await this.hosts.get(organizationId, ref.hostId), ref)));
  }

  /** The organization's exchanges for people, one entry for each pair of ends, the latest first. */
  async exchanges(organizationId: string, options: { q?: string; cursor?: string; locale?: NoticeLocale; reader?: string } = {}): Promise<ExchangesPage> {
    return readExchanges(this.notes, { organizationId, now: this.now(), retentionDays: await this.retentionDays(organizationId), locale: options.locale, reader: options.reader }, options);
  }

  /** Individual notes, newest first. Reading the history does not acknowledge a delivery. */
  async history(organizationId: string, options: HistoryOptions & { reader?: string } = {}): Promise<HistoryPage> {
    return readHistory(this.notes, { organizationId, now: this.now(), retentionDays: await this.retentionDays(organizationId), locale: options.locale, reader: options.reader }, options);
  }

  /**
   * A host reported its sessions: the delivery of an ended session's notes and its switch end, by
   * the same reading of a heartbeat as claims (`endedUnlessListed`). The notes
   * an ended session sent are marked too, and a running session's notes follow its name.
   *
   * ⚠ A SENDER ENDS ONLY AFTER A REPORT NAMED IT (`senderUnreported`). A session can send before
   * any report lists it, and a report read before it started is handled after: the agent's slowest
   * look took 3.5 seconds, and it repeats its last list while tmux does not answer. No time tells
   * such a report from one that says the session ended. The cost: the notes of a session that sent
   * one and ended between two reports never say that it ended. A receiver needs no such rule: only
   * a session of the last report is left a note (`receiver`).
   */
  async noteHeartbeat(hostId: string, sessions: MuxSession[], nativeListed?: boolean, before: readonly MuxSession[] = []): Promise<void> {
    const at = this.now();
    // Raw bigint columns are strings on PostgreSQL and numbers on SQLite.
    type Time = string | number | null;
    const [received, sent, muted] = await Promise.all([
      this.notes.createQueryBuilder("note").distinct(true)
        .select("note.organizationId", "organizationId").addSelect("note.backend", "backend").addSelect("note.sessionKey", "sessionKey").addSelect("note.sessionName", "sessionName")
        .addSelect("note.sessionCreatedAt", "made")
        .where("note.hostId = :hostId AND note.sessionEndedAt IS NULL", { hostId })
        .getRawMany<{ organizationId: string; backend: "native" | "tmux"; sessionKey: string; sessionName: string | null; made: Time }>(),
      this.notes.createQueryBuilder("note").distinct(true)
        .select("note.organizationId", "organizationId").addSelect("note.senderKey", "senderKey").addSelect("note.senderUnreported", "unreported")
        .addSelect("note.senderSessionCreatedAt", "made")
        .where("note.senderKind = 'session' AND note.senderEndedAt IS NULL AND note.senderKey LIKE :sender", { sender: `session:${hostId}/%` })
        .getRawMany<{ organizationId: string; senderKey: string; unreported: boolean | number | null; made: Time }>(),
      this.mutes.find({ where: { hostId } }),
    ]);
    const live = new Map<string, MuxSession>();
    for (const session of sessions) {
      for (const backend of ["tmux", "native"] as const) {
        const key = sessionKeyOf(session, backend);
        if (key !== null) live.set(`${backend}/${key}`, session);
      }
    }
    // On upgrade, a row has no time yet. The report the agent just replaced can still identify it.
    const previous = new Map(before.map((session) => [sessionKeyOf(session, "tmux"), tmuxTime(session)]));
    const check = (ref: NoteSessionRef, made: Time): { name?: string; time: number | null; ended: boolean } => {
      const session = live.get(`${ref.backend}/${ref.sessionKey}`);
      if (!session) return { time: null, ended: endedUnlessListed({ sessions, nativeListed }, ref.backend) };
      const time = tmuxTime(session);
      const was = made === null ? previous.get(ref.sessionKey) : Number(made);
      return { name: nameLine(session.name), time, ended: anotherSession(was, time) };
    };
    /** The ended sessions, each once, whichever end of their notes named them. */
    const ends = new Map<string, { organizationId: string; ref: NoteSessionRef; time: number | null }>();
    const changed = new Set<string>();
    const end = (organizationId: string, ref: NoteSessionRef, time: number | null): void => void ends.set(`${organizationId} ${sessionSenderKey(ref)}`, { organizationId, ref, time });
    for (const row of received) {
      const ref = { hostId, backend: row.backend, sessionKey: row.sessionKey };
      const { name, time, ended } = check(ref, row.made);
      if (ended) end(row.organizationId, ref, time);
      else if ((name && name !== row.sessionName) || (row.made === null && time !== null)) {
        await this.notes.update(
          { organizationId: row.organizationId, ...this.ofRunning(ref), sessionCreatedAt: row.made === null ? IsNull() : Number(row.made) },
          { ...(name ? { sessionName: name } : {}), ...(time !== null ? { sessionCreatedAt: time } : {}) },
        );
      }
    }
    for (const row of sent) {
      const ref = sessionOfSenderKey(row.senderKey);
      if (!ref) continue;
      const { name, time, ended } = check(ref, row.made);
      const where = { organizationId: row.organizationId, senderKey: row.senderKey, senderEndedAt: IsNull() };
      if (!row.unreported) {
        if (ended) end(row.organizationId, ref, time);
        else if (row.made === null && time !== null) {
          await this.notes.update({ ...where, senderUnreported: IsNull(), senderSessionCreatedAt: IsNull() }, { senderSessionCreatedAt: time });
        }
      } else if (name !== undefined) {
        await this.notes.update(
          { ...where, senderUnreported: true },
          { senderUnreported: null, senderSessionCreatedAt: time, ...(name ? { senderSessionName: name } : {}) },
        );
        changed.add(row.organizationId);
      }
    }
    for (const { organizationId, ref, time } of ends.values()) {
      await this.endSession(organizationId, ref, at, await this.retentionDays(organizationId), time);
      changed.add(organizationId);
    }
    for (const row of muted) {
      const { time, ended } = check(row, row.sessionCreatedAt);
      const where = { hostId, backend: row.backend, sessionKey: row.sessionKey, sessionCreatedAt: row.sessionCreatedAt ?? IsNull() };
      if (ended) {
        await this.mutes.delete(where);
        changed.add(row.organizationId);
      } else if (row.sessionCreatedAt === null && time !== null) await this.mutes.update(where, { sessionCreatedAt: time });
    }
    for (const scope of changed) this.events.publishNotesChanged(scope);
  }

  /**
   * Marks a session ended at both ends of its notes: the ones left for it are delivered no more (and
   * go, with a retention of 0), and the ones it sent say that it ended. Never a note sent after `at`,
   * when the report came: the id may be a new session's by then.
   *
   * ⚠ ONE STATEMENT, SO BOTH ENDS CARRY ONE TIME, whatever fails: the time is what tells apart the
   * sessions that had the same tmux id (`note-exchange.ts`), and two times would be two sessions.
   */
  private async endSession(organizationId: string, ref: NoteSessionRef, at: number, days: number, current: number | null): Promise<void> {
    // A new session may already have sent and received notes since the report was stored.
    const older = (column: string): string => current === null ? "" : ` AND ("${column}" IS NULL OR "${column}" <> :current)`;
    if (days === 0) {
      await this.notes.delete({ organizationId, ...this.ofRunning(ref), createdAt: LessThanOrEqual(new Date(at)), ...(current === null ? {} : { sessionCreatedAt: Or(IsNull(), Not(current)) }) });
    }
    const received = `"hostId" = :hostId AND "backend" = :backend AND "sessionKey" = :sessionKey AND "sessionEndedAt" IS NULL${older("sessionCreatedAt")}`;
    const sent = `"senderKey" = :senderKey AND "senderEndedAt" IS NULL AND "senderUnreported" IS NULL${older("senderSessionCreatedAt")}`;
    const marks = [
      ...Object.entries({ ...endDelivery(at), sessionEndedAt: new Date(at) }).map(([column, value]) => ({ column, value, which: received })),
      { column: "senderEndedAt", value: new Date(at), which: sent },
    ];
    await this.notes.createQueryBuilder().update()
      .set(Object.fromEntries(marks.map(({ column, which }) => [column, () => `CASE WHEN ${which} THEN :${column} ELSE "${column}" END`])))
      .where(`"organizationId" = :organizationId AND "createdAt" <= :at AND ((${received}) OR (${sent}))`)
      .setParameters({ organizationId, ...ref, current, senderKey: sessionSenderKey(ref), at: new Date(at), ...Object.fromEntries(marks.map(({ column, value }) => [column, value])) })
      .execute();
  }

  /**
   * Ends what time ends, and returns how many rows went:
   *
   * - a note past its organization's retention loses its text, and a row without text goes once its
   *   sender's window has passed, as the limit counts it (`send`). The setting is read here each
   *   time, so a shorter retention takes effect at the next sweep;
   * - a note that ran out since the last sweep is told to the screens, whose unread count it was in;
   * - a row whose host is not in its organization goes. `hostLeft` removes those at once; one it
   *   missed (a send in flight, a server that stopped) would otherwise stay for the whole retention.
   */
  async sweep(): Promise<number> {
    const now = this.now();
    const over = { expiresAt: LessThanOrEqual(new Date(now)) };
    const ranOut = await this.notes.createQueryBuilder("note").distinct(true).select("note.organizationId", "organizationId")
      .where({ expiresAt: And(MoreThan(new Date(this.sweptAt)), LessThanOrEqual(new Date(now))) }).getRawMany<{ organizationId: string }>();
    const changed = new Set(ranOut.map((row) => row.organizationId));
    for (const { organizationId } of await this.notes.query<{ organizationId: string }[]>(NOTE_SCOPES)) {
      const past = { createdAt: LessThanOrEqual(keptSince(now, await this.retentionDays(organizationId))) };
      const result = await this.notes.update({ organizationId, ...over, ...past, text: Not("") }, WITHOUT_TEXT);
      if ((result.affected ?? 0) > 0) changed.add(organizationId);
    }
    const gone = [
      await this.notes.delete({ ...over, text: "", createdAt: LessThanOrEqual(new Date(now - NOTE_LIMITS.windowSec * 1000)) }),
      await this.notes.delete({ ...over, text: "", sessionEndedAt: Not(IsNull()) }),
    ];
    for (const { id, organizationId } of await this.notes.query<{ id: string; organizationId: string }[]>(HOSTS_WITH_OTHERS_NOTES)) {
      gone.push(await this.notes.delete({ hostId: id, organizationId: Not(organizationId) }));
    }
    this.sweptAt = now;
    for (const scope of changed) this.events.publishNotesChanged(scope);
    return gone.reduce((total, result) => total + (result.affected ?? 0), 0);
  }

  /** A host left `organizationId`: a note never leaves its organization. */
  async hostLeft(hostId: string, organizationId: string): Promise<void> {
    await this.notes.delete({ hostId, organizationId });
    await this.mutes.delete({ hostId, organizationId });
    this.events.publishNotesChanged(organizationId);
  }

  /**
   * The sessions a note can be left for from anywhere in the organization, `first`'s host before
   * the others: at most `limit`, and how many more there are. `name` and `hostLabel` are whole names
   * and narrow the search before the limit does, so a session past it is found by its name.
   *
   * ⚠ WHAT `send` REFUSES IS LEFT OUT AND NOT COUNTED (`receiver`): "more" must not say that a
   * session with notes off is there.
   */
  async targets(organizationId: string, first: string, filter: { name?: string; hostLabel?: string }, limit: number): Promise<{ targets: NoteTarget[]; more: number }> {
    // PostgreSQL refuses a NUL in a text parameter, and the label is a caller's.
    const hosts = await this.hosts.reported(organizationId, filter.hostLabel === undefined ? undefined : wellFormed(filter.hostLabel));
    const off = new Map((await this.mutes.find({ where: { hostId: In(hosts.map((host) => host.id)) } })).map((mute) => [sessionSenderKey(mute), mute]));
    const name = filter.name === undefined ? undefined : nameLine(filter.name);
    const found = [...hosts.filter((host) => host.id === first), ...hosts.filter((host) => host.id !== first)].flatMap((host) =>
      (host.lastHeartbeat?.sessions ?? []).flatMap((session): NoteTarget[] => {
        const backend = session.backend ?? "tmux";
        const sessionKey = sessionKeyOf(session, backend);
        if (sessionKey === null) return [];
        const ref: NoteSessionRef = { hostId: host.id, backend, sessionKey };
        const mute = off.get(sessionSenderKey(ref));
        if (this.receiver(host, ref, !!mute && !anotherSession(mute.sessionCreatedAt, tmuxTime(session))) !== session) return [];
        const shown = nameLine(session.name) || sessionKey;
        return name === undefined || name === shown ? [{ ...ref, name: shown, hostLabel: nameLine(host.label) }] : [];
      }));
    return { targets: found.slice(0, limit), more: Math.max(0, found.length - limit) };
  }

  /**
   * The running session a note for `ref` goes to, or why none can be left. ⚠ THE ONE RULE, for
   * `send` and for `targets`: a session told it can leave a note must not be refused by a second one.
   */
  private receiver(host: NoteHost, ref: NoteSessionRef, muted: boolean): MuxSession | AppException {
    const running = reportedSession(host, ref);
    if (!running) return new AppException("NOTE_SESSION_NOT_FOUND", "The session is not in its host's last report. A note is left for a running session.", 404);
    if (muted) return new AppException("NOTE_TARGET_OFF", "Notes are turned off for this session.", 409);
    return running;
  }

  /**
   * pdmux's overlap note about `about`: the one already there is updated in place, or null when
   * there is none yet. ⚠ UNREAD AGAIN ONLY WHEN THE OVERLAP CHANGED, AT MOST ONCE IN
   * `NOTE_LIMITS.overlapUnreadSec`. Marked unread on every claim change of the other session, the
   * note had its program told again 25 times in 50 rounds. A new shape (`dedupeKey`) after that
   * time makes it new again (its time is the last time it was); otherwise only its text follows, in
   * both languages: one left as it was would tell people of another overlap than the session reads of.
   */
  private async overlap(
    notes: Repository<SessionNote>,
    ref: NoteSessionRef,
    live: FindOptionsWhere<SessionNote>,
    about: string,
    fresh: { text: string; textKo: string | null; dedupeKey: string | null; createdAt: Date; readAt: null; readBy: null; expiresAt: Date },
    now: number,
    days: number,
  ): Promise<{ row: SessionNote; changed: boolean } | null> {
    const theirs = { senderKind: "pdmux" as const, senderKey: IsNull(), dedupeKey: Like(`${aboutTag(about)}%`) };
    const current = await notes.findOne({ where: { ...live, ...theirs } });
    if (!current) {
      // One that ran out still holds its key in the dedupe index: it lets go, and the overlap leaves a new note.
      await this.retire(notes, { ...ref, ...theirs }, now, days);
      return null;
    }
    const changedShape = current.dedupeKey !== fresh.dedupeKey;
    if (changedShape && now - current.createdAt.getTime() >= NOTE_LIMITS.overlapUnreadSec * 1000) {
      await notes.update({ id: current.id }, fresh);
      return { row: Object.assign(current, fresh), changed: true };
    }
    if (!changedShape && current.text === fresh.text && current.textKo === fresh.textKo) return { row: current, changed: false };
    const quiet = { text: fresh.text, textKo: fresh.textKo, dedupeKey: fresh.dedupeKey };
    await notes.update({ id: current.id }, quiet);
    return { row: Object.assign(current, quiet), changed: true };
  }

  /**
   * Room for a person's note among the people's: the person's own oldest note to replace, or
   * null to add one. ⚠ A PERSON NEVER PUSHES OUT ANOTHER PERSON'S NOTE, AND HOLDS AT MOST
   * `NOTE_LIMITS.perPerson`. Without the second, one person's ten notes filled the room and every
   * other person was refused for a day. A person with `perPerson` live notes, or with any when the
   * room is full, replaces their own oldest; a person with none in a full room is refused.
   */
  private async personPlace(notes: Repository<SessionNote>, received: FindOptionsWhere<SessionNote>, from: NoteSender): Promise<SessionNote | null> {
    const live = { ...received, senderKind: "person" as const };
    const mine = from.key === null ? [] : await notes.find({ where: { ...live, senderKey: from.key }, order: { createdAt: "ASC", id: "ASC" } });
    const full = (await notes.count({ where: live })) >= NOTE_LIMITS.fromPeople;
    if (mine.length >= NOTE_LIMITS.perPerson || (full && mine.length > 0)) return mine[0] ?? null;
    if (!full) return null;
    throw new AppException(
      "NOTE_PEOPLE_FULL",
      `This session already holds ${NOTE_LIMITS.fromPeople} notes from people. A note goes when it expires, or when the person who left it leaves a newer one.`,
      409,
    );
  }

  /**
   * Keeps sessions and runs, and pdmux, within their rooms (`NOTE_ROOMS`), taking only from the
   * sender's kind and never the note just sent (`sent`); the oldest goes first, equal times in a
   * fixed order (the id). ⚠ ONLY NOTES THE SESSION CAN STILL RECEIVE TAKE ROOM (`received`): the ones
   * kept for people would push out live ones. Among sessions and runs a sender keeps its newest
   * `NOTE_LIMITS.perSender` first; the room of 30 is shared, so others can push out a sender's.
   */
  private async keepRoom(notes: Repository<SessionNote>, received: FindOptionsWhere<SessionNote>, from: NoteSender, now: number, sent: string, days: number): Promise<void> {
    const room = NOTE_ROOMS.find((entry) => entry.kinds.includes(from.kind));
    if (!room) return;
    const oldestFirst = { createdAt: "ASC", id: "ASC" } as const;
    const live = { ...received, id: Not(sent) };
    const gone: SessionNote[] = [];
    if (room.perSender) {
      const own = from.key !== null ? { senderKey: from.key } : { senderKey: IsNull(), senderKind: from.kind };
      const mine = await notes.find({ where: { ...live, ...own, ...sameTime(from.sessionCreatedAt ?? null, "senderSessionCreatedAt") }, order: oldestFirst });
      gone.push(...mine.slice(0, Math.max(mine.length + 1 - NOTE_LIMITS.perSender, 0)));
    }
    const kind = await notes.find({ where: { ...live, senderKind: In([...room.kinds]) }, order: oldestFirst });
    const left = kind.filter((row) => !gone.some((out) => out.id === row.id));
    gone.push(...left.slice(0, Math.max(left.length + 1 - room.size, 0)));
    await this.pushOut(notes, gone, now, days);
  }

  /**
   * Takes notes out of the session; people keep them. With a retention of 0 nothing is kept: pdmux's
   * go, and one with a sender the limit counts stays without its text until its window has passed.
   */
  private async pushOut(notes: Repository<SessionNote>, rows: readonly SessionNote[], now: number, days: number): Promise<void> {
    const counted = days > 0 ? [] : rows.filter((row) => row.senderKey !== null).map((row) => row.id);
    const others = rows.map((row) => row.id).filter((id) => !counted.includes(id));
    if (counted.length > 0) await notes.update({ id: In(counted) }, { ...endDelivery(now), ...WITHOUT_TEXT });
    if (others.length > 0) await this.retire(notes, { id: In(others) }, now, days);
  }

  /** Ends the delivery of `which`: kept for people, or gone with a retention of 0. */
  private async retire(notes: Repository<SessionNote>, which: FindOptionsWhere<SessionNote>, now: number, days: number): Promise<void> {
    if (days > 0) await notes.update(which, endDelivery(now));
    else await notes.delete(which);
  }

  private view(row: SessionNote): NoteView {
    return {
      id: row.id,
      from: { kind: row.senderKind, name: row.senderName },
      kind: row.kind,
      text: row.text,
      createdAt: row.createdAt.toISOString(),
      read: row.readAt !== null,
    };
  }
}
