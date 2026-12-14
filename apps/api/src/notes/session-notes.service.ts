import { NOTE_LIMITS, cleanNoteText, cutText, noteTextProblem, type NoteKind, type NoteSenderKind } from "@pdmux/core";
import type { MuxSession } from "@pdmux/protocol";
import { createHash } from "node:crypto";
import { In, IsNull, LessThanOrEqual, Like, MoreThan, Not, type Repository } from "typeorm";

import { AppException } from "../common/app-exception";
import { wellFormed } from "../common/text-cut";
import { isUniqueViolation } from "../automation/automation-slots";
import { sessionKeyOf } from "../automation/session-dispatch.service";
import { HEARTBEAT_SESSIONS_MAX } from "../claims/claims.service";
import { ProductLogger } from "../logging/product-logger";
import { SessionNote, SessionNoteMute } from "./session-note.entity";

/** A session, as notes key it. */
export interface NoteSessionRef {
  hostId: string;
  backend: "native" | "tmux";
  sessionKey: string;
}

/** Who sends a note. The server sets it from the caller; nothing a sender writes can change it. */
export interface NoteSender {
  kind: NoteSenderKind;
  /** What the rate limit counts by; null for pdmux, which is not limited. */
  key: string | null;
  name: string;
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
  /** Notes the filter matched beyond `notes`. */
  more: number;
}

/** A session's unread count, for the screens. */
export interface NoteCount extends NoteSessionRef {
  unread: number;
  muted: boolean;
}

/** What the service reads of a host: the scoped lookup (404 out of scope). */
export interface NoteHosts {
  get(organizationId: string, hostId: string): Promise<{ id: string; label: string; lastHeartbeat: { sessions?: MuxSession[] } | null }>;
}

export interface NoteEvents {
  publishNotesChanged(scopeId: string): void;
}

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

/** The key the rate limit counts a session sender by. */
export function sessionSenderKey(ref: NoteSessionRef): string {
  return `session:${ref.hostId}/${ref.backend}/${ref.sessionKey}`;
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
 */
export class SessionNotesService {
  private readonly logger = new ProductLogger(SessionNotesService.name);

  constructor(
    private readonly notes: Repository<SessionNote>,
    private readonly mutes: Repository<SessionNoteMute>,
    private readonly hosts: NoteHosts,
    private readonly events: NoteEvents,
    private readonly now: () => number = Date.now,
  ) {}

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
   * ⚠ A NOTE PUSHED OUT OR REPLACED STILL COUNTS FOR ITS SENDER'S LIMIT. It is hidden (expired
   * now, its text removed) and the sweep keeps it until its window has passed: deleted at once,
   * a person whose fourth note replaces their oldest would never reach the limit, and a session
   * pushed out by others could send again at once.
   *
   * ⚠ THE COUNT AND THE WRITE ARE ONE STEP PER SESSION. Counted and then written without a
   * lock, parallel sends all passed the count (30 of 30 against a limit of 10). Every send to
   * one session runs after the one before it: in this process by `serial`, and across processes
   * (the API and the worker) in a transaction that first takes the session's advisory lock on
   * PostgreSQL, as the engine's subject lock does.
   */
  async send(organizationId: string, to: NoteSessionRef, from: NoteSender, raw: string, options: { kind?: NoteKind; dedupeKey?: string; about?: string } = {}): Promise<NoteView> {
    const text = cleanNoteText(raw);
    const problem = noteTextProblem(text);
    if (problem) throw new AppException(problem.code, problem.message, 400);
    await this.assertRunning(organizationId, to);
    if (await this.isMuted(to)) {
      throw new AppException("NOTE_TARGET_OFF", "Notes are turned off for this session.", 409);
    }
    const key = noteLockKey(organizationId, to);
    const dedupeKey = options.about !== undefined && options.dedupeKey !== undefined ? `${aboutTag(options.about)}${options.dedupeKey}` : (options.dedupeKey ?? null);
    const outcome = await this.serial(key, () => this.locked(key, async (notes): Promise<{ row: SessionNote; changed: boolean }> => {
      const now = this.now();
      if (from.key !== null) {
        const recent = await notes.count({
          where: { ...to, senderKey: from.key, createdAt: MoreThan(new Date(now - NOTE_LIMITS.windowSec * 1000)) },
        });
        if (recent >= NOTE_LIMITS.perSender) {
          throw new AppException("NOTE_RATE_LIMITED", `One sender may leave at most ${NOTE_LIMITS.perSender} notes for a session in ${NOTE_LIMITS.windowSec / 60} minutes.`, 429);
        }
      }
      const fresh = { text, dedupeKey, createdAt: new Date(now), readAt: null, expiresAt: new Date(now + NOTE_LIMITS.ttlSec * 1000) };
      if (options.about !== undefined && from.kind === "pdmux") {
        const updated = await this.overlap(notes, to, options.about, fresh, now);
        if (updated) return updated;
      }
      const replaced = from.kind === "person" ? await this.personPlace(notes, to, from, now) : null;
      const row = notes.create({
        organizationId,
        ...to,
        senderKind: from.kind,
        senderKey: from.key,
        senderName: cutText(cleanNoteText(from.name).replace(/\n/g, " "), 255) || "?",
        kind: options.kind ?? "text",
        ...fresh,
      });
      const stored = await notes.save(row);
      if (replaced) await this.pushOut(notes, [replaced], now);
      else await this.keepRoom(notes, to, from, now, stored.id);
      return { row: stored, changed: true };
    }));
    if (outcome.changed) this.events.publishNotesChanged(organizationId);
    return this.view(outcome.row);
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

  /** `work` with the notes table: on PostgreSQL in a transaction that holds the advisory lock `key` until it commits. */
  private async locked<T>(key: string, work: (notes: Repository<SessionNote>) => Promise<T>): Promise<T> {
    const manager = this.notes.manager;
    if (manager.connection.options.type !== "postgres") return work(this.notes);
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
   */
  async leaveOverlap(organizationId: string, to: NoteSessionRef, text: string, shape: string, about: string): Promise<void> {
    try {
      await this.send(organizationId, to, { kind: "pdmux", key: null, name: "pdmux" }, cutText(text, NOTE_LIMITS.text), { kind: "overlap", dedupeKey: shape, about });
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
    const live = { organizationId, ...ref, expiresAt: MoreThan(new Date(this.now())) };
    const unread = await this.notes.count({ where: { ...live, readAt: IsNull() } });
    const where = options.unreadOnly ? { ...live, readAt: IsNull() } : live;
    const matched = options.unreadOnly ? unread : await this.notes.count({ where });
    // `take: 0` is a LIMIT 0 to TypeORM: the counts alone, as the hook asks.
    const rows = await this.notes.find({ where, order: options.newest ? { createdAt: "DESC", id: "DESC" } : { createdAt: "ASC", id: "ASC" }, take: limit });
    if (options.newest) rows.reverse();
    return { notes: rows.map((row) => this.view(row)), unread, more: Math.max(0, matched - rows.length) };
  }

  /** What a person sees of a session of the organization: its notes and whether it takes new ones. */
  async read(organizationId: string, ref: NoteSessionRef, options: { unreadOnly?: boolean; newest?: boolean } = {}): Promise<NoteListResult & { accepting: boolean }> {
    await this.hosts.get(organizationId, ref.hostId);
    const listed = await this.list(organizationId, ref, options);
    return { ...listed, accepting: !(await this.isMuted(ref)) };
  }

  /** Marks the session's notes among `ids` read; returns how many it marked. */
  async ack(organizationId: string, ref: NoteSessionRef, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const result = await this.notes.update({ organizationId, ...ref, id: In([...ids]), readAt: IsNull() }, { readAt: new Date(this.now()) });
    const marked = result.affected ?? 0;
    if (marked > 0) this.events.publishNotesChanged(organizationId);
    return marked;
  }

  /** Marks every unread live note of a session read, the ones a list did not show included. */
  async ackAll(organizationId: string, ref: NoteSessionRef): Promise<number> {
    const now = new Date(this.now());
    const result = await this.notes.update({ organizationId, ...ref, readAt: IsNull(), expiresAt: MoreThan(now) }, { readAt: now });
    const marked = result.affected ?? 0;
    if (marked > 0) this.events.publishNotesChanged(organizationId);
    return marked;
  }

  /** Turns a session's notes on or off. Off keeps the notes it has and refuses new ones. */
  async setAccepting(organizationId: string, ref: NoteSessionRef, accepting: boolean): Promise<void> {
    await this.hosts.get(organizationId, ref.hostId);
    if (accepting) {
      await this.mutes.delete({ ...ref });
    } else {
      try {
        await this.mutes.insert({ ...ref, organizationId, createdAt: new Date(this.now()) });
      } catch (error) {
        // Already off.
        if (!isUniqueViolation(error)) throw error;
      }
    }
    this.events.publishNotesChanged(organizationId);
  }

  /** Every session of the organization with a live note or notes turned off. */
  async counts(organizationId: string): Promise<NoteCount[]> {
    const rows = await this.notes.find({
      where: { organizationId, expiresAt: MoreThan(new Date(this.now())) },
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
    const session = (host.lastHeartbeat?.sessions ?? []).find((candidate) => sessionKeyOf(candidate, ref.backend) === ref.sessionKey);
    return { kind: "session", key: sessionSenderKey(ref), name: `${session?.name || ref.sessionKey} (${host.label})` };
  }

  /** Whether a person turned the session's notes off. */
  async isMuted(ref: NoteSessionRef): Promise<boolean> {
    return (await this.mutes.count({ where: { ...ref } })) > 0;
  }

  /**
   * A host reported its sessions: the notes and the switch of a session that ended go, by the
   * same reading of a heartbeat as claims (`ClaimsService.noteHeartbeat`): a list at the
   * protocol's cap ends nothing, and native sessions end only when the list names any.
   */
  async noteHeartbeat(hostId: string, sessions: MuxSession[]): Promise<void> {
    const [rows, muted] = await Promise.all([
      this.notes.find({ where: { hostId }, select: { id: true, organizationId: true, hostId: true, backend: true, sessionKey: true } }),
      this.mutes.find({ where: { hostId } }),
    ]);
    if (sessions.length >= HEARTBEAT_SESSIONS_MAX) return;
    const live = new Set<string>();
    for (const session of sessions) {
      for (const backend of ["tmux", "native"] as const) {
        const key = sessionKeyOf(session, backend);
        if (key !== null) live.add(`${backend}/${key}`);
      }
    }
    const nativeAnswered = sessions.some((session) => sessionKeyOf(session, "native") !== null);
    const ended = (row: NoteSessionRef): boolean => !live.has(`${row.backend}/${row.sessionKey}`) && (row.backend === "tmux" || nativeAnswered);
    const gone = rows.filter(ended);
    if (gone.length > 0) await this.notes.delete({ id: In(gone.map((row) => row.id)) });
    for (const row of muted.filter(ended)) await this.mutes.delete({ hostId: row.hostId, backend: row.backend, sessionKey: row.sessionKey });
    for (const scope of new Set(gone.map((row) => row.organizationId))) this.events.publishNotesChanged(scope);
  }

  /**
   * Removes the notes whose lifetime ended; returns how many. A note pushed out stays until its
   * sender's window has passed, as the limit counts it (`send`).
   */
  async sweep(): Promise<number> {
    const now = this.now();
    const expired = await this.notes.find({
      where: { expiresAt: LessThanOrEqual(new Date(now)), createdAt: LessThanOrEqual(new Date(now - NOTE_LIMITS.windowSec * 1000)) },
      select: { id: true, organizationId: true },
    });
    if (expired.length === 0) return 0;
    await this.notes.delete({ id: In(expired.map((row) => row.id)) });
    for (const scope of new Set(expired.map((row) => row.organizationId))) this.events.publishNotesChanged(scope);
    return expired.length;
  }

  /** A host left `organizationId`: a note never leaves its organization. */
  async hostLeft(hostId: string, organizationId: string): Promise<void> {
    await this.notes.delete({ hostId, organizationId });
    await this.mutes.delete({ hostId, organizationId });
    this.events.publishNotesChanged(organizationId);
  }

  private async assertRunning(organizationId: string, ref: NoteSessionRef): Promise<void> {
    const host = await this.hosts.get(organizationId, ref.hostId);
    const running = (host.lastHeartbeat?.sessions ?? []).some((session) => sessionKeyOf(session, ref.backend) === ref.sessionKey);
    if (!running) {
      throw new AppException("NOTE_SESSION_NOT_FOUND", "The session is not in its host's last report. A note is left for a running session.", 404);
    }
  }

  /**
   * pdmux's overlap note about `about`: the one already there is updated in place, or null when
   * there is none yet. ⚠ UNREAD AGAIN ONLY WHEN THE OVERLAP CHANGED, AT MOST ONCE IN
   * `NOTE_LIMITS.overlapUnreadSec`. Marked unread on every claim change of the other session, the
   * note had its program told again 25 times in 50 rounds. A new shape (`dedupeKey`) after that
   * time makes it new again (its time is the last time it was); otherwise only its text follows.
   */
  private async overlap(
    notes: Repository<SessionNote>,
    ref: NoteSessionRef,
    about: string,
    fresh: { text: string; dedupeKey: string | null; createdAt: Date; readAt: null; expiresAt: Date },
    now: number,
  ): Promise<{ row: SessionNote; changed: boolean } | null> {
    const current = await notes.findOne({ where: { ...ref, senderKind: "pdmux", senderKey: IsNull(), dedupeKey: Like(`${aboutTag(about)}%`) } });
    if (!current) return null;
    if (current.expiresAt.getTime() <= now) {
      // Expired and not swept yet: it goes, and the overlap leaves a new note.
      await notes.delete({ id: current.id });
      return null;
    }
    const changedShape = current.dedupeKey !== fresh.dedupeKey;
    if (changedShape && now - current.createdAt.getTime() >= NOTE_LIMITS.overlapUnreadSec * 1000) {
      await notes.update({ id: current.id }, fresh);
      return { row: Object.assign(current, fresh), changed: true };
    }
    if (!changedShape && current.text === fresh.text) return { row: current, changed: false };
    const quiet = { text: fresh.text, dedupeKey: fresh.dedupeKey };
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
  private async personPlace(notes: Repository<SessionNote>, ref: NoteSessionRef, from: NoteSender, now: number): Promise<SessionNote | null> {
    const live = { ...ref, senderKind: "person" as const, expiresAt: MoreThan(new Date(now)) };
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
   * fixed order (the id). ⚠ ONLY LIVE NOTES TAKE ROOM: an expired note waits for the sweep, and
   * counting it pushed out live ones. Among sessions and runs a sender keeps its newest
   * `NOTE_LIMITS.perSender` first; the room of 30 is shared, so others can push out a sender's.
   */
  private async keepRoom(notes: Repository<SessionNote>, ref: NoteSessionRef, from: NoteSender, now: number, sent: string): Promise<void> {
    const room = NOTE_ROOMS.find((entry) => entry.kinds.includes(from.kind));
    if (!room) return;
    const oldestFirst = { createdAt: "ASC", id: "ASC" } as const;
    const live = { ...ref, expiresAt: MoreThan(new Date(now)), id: Not(sent) };
    const gone: SessionNote[] = [];
    if (room.perSender) {
      const own = from.key !== null ? { senderKey: from.key } : { senderKey: IsNull(), senderKind: from.kind };
      const mine = await notes.find({ where: { ...live, ...own }, order: oldestFirst });
      gone.push(...mine.slice(0, Math.max(mine.length + 1 - NOTE_LIMITS.perSender, 0)));
    }
    const kind = await notes.find({ where: { ...live, senderKind: In([...room.kinds]) }, order: oldestFirst });
    const left = kind.filter((row) => !gone.some((out) => out.id === row.id));
    gone.push(...left.slice(0, Math.max(left.length + 1 - room.size, 0)));
    await this.pushOut(notes, gone, now);
  }

  /**
   * Takes notes out of the session. One with a sender the limit counts is hidden, not deleted: it
   * expires now and its text goes, and the sweep removes it after its window (`send`). pdmux's go.
   */
  private async pushOut(notes: Repository<SessionNote>, rows: readonly SessionNote[], now: number): Promise<void> {
    const counted = rows.filter((row) => row.senderKey !== null).map((row) => row.id);
    const others = rows.filter((row) => row.senderKey === null).map((row) => row.id);
    if (counted.length > 0) await notes.update({ id: In(counted) }, { text: "", dedupeKey: null, expiresAt: new Date(now) });
    if (others.length > 0) await notes.delete({ id: In(others) });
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
