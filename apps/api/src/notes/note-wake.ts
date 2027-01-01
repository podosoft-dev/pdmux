import { backgroundLeft } from "@pdmux/core";
import type { LocalNoteFate, MuxActivity, MuxSession } from "@pdmux/protocol";
import { createHash } from "node:crypto";
import { In, IsNull, LessThanOrEqual, MoreThanOrEqual, Not, type Repository } from "typeorm";

import type { AuditEntry } from "../audit/audit-events";
import { isUniqueViolation } from "../automation/automation-slots";
import { noteLine } from "../automation/note-line";
import { answeredByPdmux, submittedByPdmux, whileSent } from "../automation/own-prompt";
import { MAY_BE_ANOTHER, anotherSession, creationTime } from "../automation/same-session";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import type { SwitchState } from "../automation/session-switches";
import { sessionKeyOf, type DispatchCaller, type NoteHold, type SessionDispatchService } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import { ProductLogger } from "../logging/product-logger";
import { hostClock, type ReportClock } from "../hosts/host-clock";
import { deliverableAt } from "./note-lifetime";
import { NOTES_READ, type NoteLineHosts } from "./note-nudge";
import { sessionSenderKey, type NoteSessionRef } from "./note-session";
import { noteSessionOf, waitingBySession, waitingNotes, WAKING, type NoteBeatHost, type WaitingNote } from "./note-waiting";
import type { SessionNote, SessionNoteMute } from "./session-note.entity";
import type { WakeDefaultSince } from "./wake-default";

/** The bounds of a wake (`docs/SESSION-NOTES.md` §9). */
export const WAKE_LIMITS = {
  /** The session has been idle this long, on two beats. */
  idleMs: 30_000,
  /** Nobody typed or answered there for this long. */
  quietMs: 2 * 60_000,
  /** Between two wakes of one session, and after one the agent refused. */
  apartMs: 10 * 60_000,
  /** Instead of that, once the note the last wake was for has been read and a newer one waits. */
  readApartMs: 60_000,
  /** Wakes of one session, with no person typing or answering there, before they are spaced out. */
  untilTyped: 3,
  /** Between two wakes from then on. */
  spentApartMs: 30 * 60_000,
  /** How long after it was last told a note that is still unread is told again: twice, and then not until a new one comes. */
  againMs: [10 * 60_000, 30 * 60_000],
  /** Longest between two tries the agent refused, each of which waits twice as long as the one before. */
  refusedApartMs: 4 * 60 * 60_000,
} as const;

/** The CLI hears of a note by its own means at the prompt that pdmux's sentence makes: within this time the two are one telling. */
const SAME_TELLING_MS = 60_000;

/**
 * The CLI's own means ask every 20 seconds, and once a minute where notes may not wake the session. Asked within this time,
 * they are at work there and the turn to tell is theirs.
 */
const OWN_MEANS_MS = 90_000;

/**
 * How long a wake waits for the first question of a command the CLI runs in the background, which may be one that waits for
 * notes: it asks every 20 seconds, and at most as long after its agent or this server was away. ⚠ NOTHING IS KNOWN OF IT THEN
 * (`asked` is memory): its end starts a turn by itself, and a sentence typed in that very second stood in the input box unsent.
 */
const WAITER_ASKS_MS = 25_000;

/** Who a wake is recorded as: pdmux, under the session's switch or the organization's default (the audit has who changed either). */
const PDMUX: DispatchCaller = { id: "pdmux", name: "pdmux", via: "note" };

const SWITCHED_OFF: NoteHold = { code: "WAKE_OFF", message: "Notes no longer wake this session, so nothing was sent" };
const NOT_IDLE: NoteHold = { code: "WAKE_NOT_IDLE", message: "The session was not idle any more, so nothing was sent" };
const TYPED: NoteHold = { code: "WAKE_TYPED", message: "Somebody typed in the session a moment ago, so nothing was sent" };
const TOO_SOON: NoteHold = { code: "WAKE_TOO_SOON", message: "Another wake of this session went out a moment ago, so nothing was sent" };
const SPENT: NoteHold = { code: "WAKE_LIMIT", message: "This session was woken several times with nobody typing there, so the next wake waits longer: nothing was sent" };

interface IdleSession {
  /** Since when, in ms by the host's clock. */
  since: number;
  /** When the session was created (`creationTime`). */
  createdAt: number | null;
  /** The session's newest note, once it was told: until a newer one comes, or `until`, nothing has to be read. */
  told: { newest: string; until: number } | undefined;
  /** Until when a wake is put off for a background command's first question, by the server's clock: set once in this idle time. */
  waiterUntil: number | undefined;
}

/** A wake that did not succeed, for the one whose note it was made for. */
export type WakeFailure = NonNullable<LocalNoteFate["wakeFailed"]>;

/** How a wake ends that did not reach its session, or may not have. */
const FAILED: ReadonlySet<SessionDispatch["status"]> = new Set(["refused", "failed", "needs-attention"]);

/** What a session's CLI heard of its notes by its own means. */
interface Heard {
  /** Its newest note then. */
  newest: string;
  /** When, by the server's clock, oldest first. */
  at: number[];
}

/**
 * One id per newest note and session, so two processes that wake a session for the same note write one row: the second
 * insert is refused. `createdAt` (`creationTime`) tells a session from the next one with its key. A UUID made of a
 * hash, as the column and the agent's frame want one. `after`: the session's latest wake that typed nothing or was for this
 * very note, so the one that follows it has an id of its own, and still the same one in both processes.
 */
export function wakeId(noteId: string, createdAt: number | null = null, after?: string): string {
  const hex = createHash("sha256").update(`pdmux note wake|${noteId}${createdAt === null ? "" : `|${createdAt}`}${after === undefined ? "" : `|after ${after}`}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Wakes a session for its notes, where its switch or the organization's default says so (`session-switches.ts`): types
 * pdmux's one sentence into an idle CLI, as the person's button does.
 *
 * ⚠ TWO SESSIONS CAN WRITE TO EACH OTHER WITH NOBODY THERE, so every bound is here and none is the sender's:
 * `WAKE_LIMITS`, one wake for all the notes that wait, and for one note three tellings at most (`againMs`). The other bounds
 * only put a wake off.
 *
 * ⚠ THE CLI'S OWN MEANS AND THIS SENTENCE ARE ONE COUNT. A hook or a waiting command of the agent tells a CLI too, and says so
 * to nobody: what is known of it here is that it asked for the count of notes (`noteList` with no rows), and it tells of a note
 * the first time it hears of it. That is kept in memory alone, so after a restart of the server a note can be told more often.
 * ⚠ THE AGENT TELLS BY ITS OWN MARK'S TIME, WHICH IS NEVER QUITE THIS ONE'S: told a moment before it was due here, a note was
 * typed as well within the minute. So the sentence waits until the CLI's own means have been silent for `OWN_MEANS_MS`.
 * ⚠ BUT THE LAST TELLING IS THE SENTENCE'S, WHATEVER THEY ASK: that they asked does not say that the AI heard, and means whose
 * words get lost would keep a note from it for good. The agent leaves that one out (`activity.wakeAgain`).
 *
 * ⚠ EVERY BOUND IS READ FROM THE STORED ROWS (`session_dispatches`, `via` `note`), so a restart changes none of them,
 * and each is judged twice: when a beat is read, and again when the row goes out (`look`). There one session's rows
 * are taken one after another, so of two processes' wakes the second one's reads that the first went out.
 *
 * ⚠ THE COUNT STARTS OVER ONLY WHEN THE HOST REPORTS A PERSON'S TYPING OR ANSWER. Turning the switch off and on does not. Nor does
 * a new tmux session with the number of one that ended, where the host does not say when they were created: it inherits the
 * count until somebody types there. Both err towards waking seldom.
 */
export class NoteWake {
  private readonly logger = new ProductLogger(NoteWake.name);
  /** Per host and idle session, as the last beat left it. */
  private readonly idle = new Map<string, Map<string, IdleSession>>();
  /** Per session (`sessionSenderKey`) with unread notes. */
  private readonly heard = new Map<string, Heard>();
  /** Per host and session, when the CLI's own means last asked while it was idle, by the server's clock. Within a turn a hook asks, which tells nothing once the turn is over. */
  private readonly asked = new Map<string, Map<string, number>>();

  constructor(
    private readonly repos: { notes: Repository<SessionNote>; mutes: Repository<SessionNoteMute>; dispatches: Repository<SessionDispatch> },
    private readonly hosts: NoteLineHosts,
    private readonly dispatches: Pick<SessionDispatchService, "submit" | "switches" | "switchesWhereInputGoes" | "isHeld">,
    private readonly audit: (entry: AuditEntry) => Promise<void>,
    private readonly defaultSince: (organizationId: string) => Promise<WakeDefaultSince>,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * ⚠ THIS RUNS ON EVERY REPORT OF EVERY HOST, and every session takes a wake by default. So: no query while no session
   * was idle long enough, one while no note waits there, two more for the switches of all of them and two for since when
   * the default holds, and then only for a session with a note that has not been told, or may be told again by now.
   */
  async noteHeartbeat(host: NoteBeatHost, sessions: readonly MuxSession[]): Promise<void> {
    const before = this.idle.get(host.id);
    const idle = new Map<string, IdleSession>();
    const ready: { ref: NoteSessionRef; key: string; activity: MuxActivity; createdAt: number | null }[] = [];
    const now = this.now();
    const clock = hostClock(host.reportedAt, host.receivedAt);
    for (const session of sessions) {
      const ref = noteSessionOf(host.id, session);
      if (ref === null || !isIdle(session.activity)) continue;
      const key = sessionSenderKey(ref);
      const earlier = before?.get(key);
      const since = session.activity.since !== undefined ? session.activity.since * 1000 : earlier?.since ?? clock.now;
      const createdAt = creationTime(session);
      // What was seen of an earlier session with the number is not this one's.
      const known = anotherSession(earlier?.createdAt, createdAt) ? undefined : earlier;
      idle.set(key, { since, createdAt, told: known?.told, waiterUntil: known?.since === since ? known.waiterUntil : undefined });
      // Two beats that show one and the same idle time, and long enough.
      if (earlier?.since !== since || clock.now - since < WAKE_LIMITS.idleMs) continue;
      ready.push({ ref, key, activity: session.activity, createdAt });
    }
    if (idle.size > 0) this.idle.set(host.id, idle);
    else this.idle.delete(host.id);
    this.forgetAsked(host.id, now);
    if (ready.length === 0) return;
    const waiting = waitingBySession(host.id, await waitingNotes(this.repos.notes, host.organizationId, host.id, now, WAKING));
    const called = ready.flatMap((session) => {
      const newest = waiting.get(session.key)?.at(-1);
      const told = idle.get(session.key)?.told;
      return newest && !(newest.id === told?.newest && now < told.until) ? [{ ...session, newest }] : [];
    });
    const switchOf = called.length > 0 ? await this.dispatches.switchesWhereInputGoes(host.organizationId, host.id) : null;
    if (!switchOf) return;
    let began: Promise<WakeDefaultSince> | undefined;
    const since = (): Promise<WakeDefaultSince> => (began ??= this.defaultSince(host.organizationId));
    for (const { ref, key, activity, createdAt, newest } of called) {
      const notes = await wakingNotes(switchOf(ref), waiting.get(key) ?? [], since);
      const until = await this.wake(host, { ...ref, createdAt }, activity, clock, notes, now);
      const seen = idle.get(key);
      if (until > now && seen && notes.at(-1) === newest) seen.told = { newest: newest.id, until };
    }
  }

  /**
   * Wakes the session for `waiting` if nothing holds it. Answers until when they are told, which no later beat changes: 0 where
   * one has to be asked again.
   * `createdAt`: when the session this report shows idle was created, which is the one that is woken and no later one.
   */
  private async wake(host: NoteBeatHost, { createdAt, ...ref }: NoteSessionRef & { createdAt: number | null }, activity: MuxActivity, clock: ReportClock, waiting: readonly WaitingNote[], now: number): Promise<number> {
    const newest = waiting.at(-1);
    if (!newest) return 0;
    const rows = await this.wakes(ref, createdAt);
    // One on its way covers what waits, but may still be taken back: asked again until it is finished.
    if (rows.some((row) => row.status === "queued" || row.status === "sent")) return 0;
    const due = this.dueAt(ref, waiting, rows);
    if (due > now) return due;
    // Theirs is the turn, but for the last: what they ask now counts as the telling, unless they fall silent.
    const asks = this.asked.get(ref.hostId)?.has(sessionSenderKey(ref)) || this.mayStillAsk(ref, activity, now);
    if (asks && this.tellings(ref, newest, rows).length < WAKE_LIMITS.againMs.length) return 0;
    if ((await this.held(ref, activity, clock, waiting, rows, now)) !== null) return 0;
    const { hookState } = await this.hosts.get(host.organizationId, host.id, ref.backend === "native");
    // The sentence counts every unread note, as `pdmux-agent note list` will: a person's and pdmux's too.
    const unread = await this.repos.notes.count({ where: { organizationId: host.organizationId, ...ref, readAt: IsNull(), sessionEndedAt: IsNull(), ...deliverableAt(now) } });
    try {
      const row = await this.dispatches.submit({
        id: wakeId(newest.id, createdAt, rows.find((row) => typedNothing(row) || row.createdAt >= newest.createdAt)?.id),
        organizationId: host.organizationId,
        hostId: host.id,
        target: { backend: ref.backend, sessionKey: ref.sessionKey },
        sessionCreatedAt: createdAt,
        action: "send",
        request: { text: noteLine(unread, hookState?.bin), submit: true },
        caller: PDMUX,
      });
      await this.audit({
        action: "note.wake",
        actorName: PDMUX.name,
        targetType: "session",
        targetId: `${ref.hostId}/${ref.backend}/${ref.sessionKey}`,
        metadata: { hostId: ref.hostId, dispatchId: row.id, notes: unread },
      });
    } catch (error: unknown) {
      // Paused, held by a run, not connected: nothing was recorded, and a later beat asks again. Or another process wakes it.
      if (error instanceof AppException || isUniqueViolation(error)) return 0;
      this.logger.warn(`Wake for notes failed host=${ref.hostId}: ${error instanceof Error ? error.name : "unknown"}`);
    }
    return 0;
  }

  /** The last look before a wake goes to the agent (`SessionDispatchService.setNoteLook`): every condition again, on what is stored now. */
  async look(row: SessionDispatch): Promise<NoteHold | null> {
    const ref: NoteSessionRef = { hostId: row.hostId, backend: row.backend, sessionKey: row.sessionKey };
    const now = this.now();
    const switches = await this.dispatches.switches(row.organizationId, row.hostId, { backend: row.backend, sessionKey: row.sessionKey });
    if (!switches.wakeOnNotes) return SWITCHED_OFF;
    const waiting = await wakingNotes(switches, await waitingNotes(this.repos.notes, row.organizationId, row.hostId, now, WAKING, ref), () => this.defaultSince(row.organizationId));
    const { session, clock } = await this.reported(row.organizationId, ref, now);
    if (!session || !isIdle(session.activity)) return waiting.length === 0 ? NOTES_READ : NOT_IDLE;
    const others = (await this.wakes(ref, creationTime(session), row.id)).filter((other) => other.sentAt !== null);
    if (waiting.length > 0 && this.dueAt(ref, waiting, others) > now) return TOO_SOON;
    return this.held(ref, session.activity, clock, waiting, others, now);
  }

  /**
   * Whether pdmux wakes the session for this note by itself, for the one who left it (`LocalNoteReceiver.wakes`); undefined when
   * it could not be read. Judged as a wake is, with the host's last report. ⚠ TRUE IS WHAT WILL BE, not what is now: the
   * thirty seconds of idling, a person's last key, the minutes between two wakes and a run that holds the session only
   * put it off. A session that waits for a person, or has no AI CLI in it, is woken by nobody until that changes. Where a
   * person switched the notes of a session off there is none to ask about: it is not taken.
   */
  async wakesFor(organizationId: string, ref: NoteSessionRef, noteId: string): Promise<boolean | undefined> {
    try {
      const now = this.now();
      const switchOf = await this.dispatches.switchesWhereInputGoes(organizationId, ref.hostId);
      if (!switchOf) return false;
      const waiting = await waitingNotes(this.repos.notes, organizationId, ref.hostId, now, WAKING, ref);
      const waking = await wakingNotes(switchOf(ref), waiting, () => this.defaultSince(organizationId));
      if (!waking.some((note) => note.id === noteId)) return false;
      const { session } = await this.reported(organizationId, ref, now);
      return session?.activity?.state === "idle" || session?.activity?.state === "busy";
    } catch (error: unknown) {
      this.logger.warn(`Whether a note wakes its session could not be read host=${ref.hostId}: ${error instanceof Error ? error.name : "unknown"}`);
      return undefined;
    }
  }

  /**
   * Which of these notes still wait after pdmux's last try to wake their session failed, for the one who left them
   * (`LocalNoteFate.wakeFailed`). A try counts from when the note came: an earlier one was for another. One that was taken back
   * (`expired`) or met another session under the number (`forAnother`) is passed over, and one still on its way says nothing.
   * ⚠ NOR IS IT A FAILURE WHILE THE CLI HEARD OF THE NOTE BY ITS OWN MEANS (`ownTelling`): a waiter that ended in that second
   * started the turn. Once that telling is over and the note still waits, it is one.
   * Empty when it could not be read: what became of the notes is answered all the same.
   */
  async failedFor(organizationId: string, noteIds: readonly string[]): Promise<Map<string, WakeFailure>> {
    const failed = new Map<string, WakeFailure>();
    if (noteIds.length === 0) return failed;
    try {
      const notes = await this.repos.notes.find({
        where: { id: In([...noteIds]), organizationId },
        select: { id: true, hostId: true, backend: true, sessionKey: true, sessionCreatedAt: true, createdAt: true },
      });
      const tried = new Map<string, SessionDispatch[]>();
      for (const note of notes) {
        const ref: NoteSessionRef = { hostId: note.hostId, backend: note.backend, sessionKey: note.sessionKey };
        const made = note.sessionCreatedAt === null ? null : Number(note.sessionCreatedAt);
        const key = `${sessionSenderKey(ref)}|${made ?? ""}`;
        const rows = tried.get(key) ?? (await this.wakes(ref, made));
        tried.set(key, rows);
        const last = rows.find((row) => row.createdAt >= note.createdAt && row.status !== "expired" && !forAnother(row));
        if (!last || !FAILED.has(last.status) || this.ownTelling(ref, note)) continue;
        failed.set(note.id, { at: (last.finishedAt ?? last.createdAt).toISOString(), code: last.code || "UNKNOWN", typed: last.status === "needs-attention" });
      }
      return failed;
    } catch (error: unknown) {
      this.logger.warn(`Whether waking a session failed could not be read: ${error instanceof Error ? error.name : "unknown"}`);
      return new Map();
    }
  }

  /**
   * Whether notes may start a turn in the session now, for its own CLI that asks (`LocalNoteListResult.mayWake`), by the rule of
   * the wakes here. With nothing unread: the switches, the pause and the notes turned off there. With unread notes one of them
   * must be able to wake it (`wakingNotes`: pdmux's own overlap note alone never does), and no run may hold the session.
   * Undefined when it could not be read, which its reader takes for a no.
   *
   * `counted`: the CLI's own means asked, which tell it of a note they had not heard of (`noteHeard`).
   *
   * ⚠ A HOOK ASKS THIS WITH NEARLY EVERY EVENT: four small reads, and the notes and the lease only where some wait.
   */
  async mayWake(organizationId: string, ref: NoteSessionRef, unread: number, counted = false): Promise<boolean | undefined> {
    if (counted && this.idle.get(ref.hostId)?.has(sessionSenderKey(ref))) this.noteAsked(ref);
    try {
      if (unread === 0) this.heard.delete(sessionSenderKey(ref));
      const switches = (await this.dispatches.switchesWhereInputGoes(organizationId, ref.hostId))?.(ref);
      if (!switches?.wakeOnNotes || (await this.repos.mutes.existsBy({ hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey }))) return false;
      if (unread === 0) return true;
      const waiting = await wakingNotes(switches, await waitingNotes(this.repos.notes, organizationId, ref.hostId, this.now(), WAKING, ref), () => this.defaultSince(organizationId));
      const may = waiting.length > 0 && !(await this.dispatches.isHeld(organizationId, ref.hostId, { backend: ref.backend, sessionKey: ref.sessionKey }));
      if (counted) await this.noteHeard(ref, waiting, may);
      return may;
    } catch (error: unknown) {
      this.logger.warn(`Whether notes may wake a session could not be read host=${ref.hostId}: ${error instanceof Error ? error.name : "unknown"}`);
      return undefined;
    }
  }

  /**
   * Whether a background command of the idle CLI may be a waiter that has not asked yet. ⚠ ONCE FOR AS LONG AS IT STAYS IDLE, NOT
   * FOR EACH NOTE: one that is there asks by then whatever comes, and notes that keep coming would put the wake off for ever.
   */
  private mayStillAsk(ref: NoteSessionRef, activity: MuxActivity, now: number): boolean {
    const idle = this.idle.get(ref.hostId)?.get(sessionSenderKey(ref));
    if (!idle || backgroundLeft(activity, "all") === 0) return false;
    idle.waiterUntil ??= now + WAITER_ASKS_MS;
    return now < idle.waiterUntil;
  }

  private noteAsked(ref: NoteSessionRef): void {
    const asked = this.asked.get(ref.hostId) ?? new Map<string, number>();
    this.asked.set(ref.hostId, asked.set(sessionSenderKey(ref), this.now()));
  }

  /** Leaves of `asked` only the host's sessions where the CLI's own means are at work. */
  private forgetAsked(hostId: string, now: number): void {
    const asked = this.asked.get(hostId);
    if (!asked) return;
    for (const [key, at] of asked) if (now - at >= OWN_MEANS_MS) asked.delete(key);
    if (asked.size === 0) this.asked.delete(hostId);
  }

  /**
   * The CLI's own means asked for the count: as the agent does, they tell of the newest note the first time, whatever the CLI is
   * doing, and once more where it is due and the CLI is idle, but never the last time. An idle CLI that may not be woken (`may`) is told nothing.
   */
  private async noteHeard(ref: NoteSessionRef, waiting: readonly WaitingNote[], may: boolean): Promise<void> {
    const newest = waiting.at(-1);
    const key = sessionSenderKey(ref);
    const idle = this.idle.get(ref.hostId)?.get(key);
    if (!newest || (idle && !may)) return;
    const now = this.now();
    const heard = this.heard.get(key);
    if (heard?.newest !== newest.id) this.heard.set(key, { newest: newest.id, at: [now] });
    // What pdmux typed counts too: a waiter that starts after it tells nothing yet.
    else if (idle && now >= dueAfter(heard.at) && apart(heard.at).length < WAKE_LIMITS.againMs.length) {
      const told = this.tellings(ref, newest, await this.wakes(ref, idle.createdAt));
      if (told.length < WAKE_LIMITS.againMs.length && now >= dueAfter(told)) heard.at.push(now);
    }
  }

  /** When the newest of `waiting` may be told, by the wakes and by what the CLI heard itself: 0 for one that was not told, `Infinity` for one told often enough. */
  private dueAt(ref: NoteSessionRef, waiting: readonly WaitingNote[], rows: readonly SessionDispatch[]): number {
    const newest = waiting.at(-1);
    if (!newest) return 0;
    // Refused because the number is another session's by now: this note is for nobody there.
    if (rows.some((row) => forAnother(row) && row.createdAt >= newest.createdAt)) return Infinity;
    return dueAfter(this.tellings(ref, newest, rows));
  }

  /** Whether the CLI's own means told it of a note as new as this one, and it is not time yet to tell it again. */
  private ownTelling(ref: NoteSessionRef, note: Pick<SessionNote, "createdAt">): boolean {
    const at = this.heard.get(sessionSenderKey(ref))?.at ?? [];
    return at.some((time) => time >= note.createdAt.getTime()) && this.now() < dueAfter(at);
  }

  /** When the note was told, by the wakes and by what the CLI heard itself, oldest first. */
  private tellings(ref: NoteSessionRef, newest: WaitingNote, rows: readonly SessionDispatch[]): number[] {
    const wakes = rows.filter((row) => !typedNothing(row) && row.createdAt >= newest.createdAt);
    const heard = this.heard.get(sessionSenderKey(ref));
    return apart([...wakes.map((row) => (row.sentAt ?? row.createdAt).getTime()), ...(heard?.newest === newest.id ? heard.at : [])]);
  }

  /** The session as its host last reported it, and that report's clock. */
  private async reported(organizationId: string, ref: NoteSessionRef, now: number): Promise<{ session: MuxSession | undefined; clock: ReportClock }> {
    // Read before the report: one that comes in between can only make a person's typing look older, which wakes less.
    const receivedAt = this.hosts.heartbeatReceivedAt(ref.hostId);
    const host = await this.hosts.get(organizationId, ref.hostId, ref.backend === "native");
    return {
      session: (host.lastHeartbeat?.sessions ?? []).find((candidate) => sessionKeyOf(candidate, ref.backend) === ref.sessionKey),
      clock: hostClock(host.lastHeartbeat?.ts ?? 0, receivedAt ?? host.lastSeenAt?.getTime() ?? now),
    };
  }

  /**
   * Why a session that is idle is not woken now, or null. `rows`: its other wakes.
   */
  private async held(ref: NoteSessionRef, activity: MuxActivity, clock: ReportClock, waiting: readonly WaitingNote[], rows: readonly SessionDispatch[], now: number): Promise<NoteHold | null> {
    const newest = waiting.at(-1);
    if (!newest) return NOTES_READ;
    if ((await this.repos.mutes.count({ where: { ...ref } })) > 0) return SWITCHED_OFF;
    const touched = Math.max(activity.humanInputAt ?? 0, activity.humanAnswerAt ?? 0);
    // The agent reports whole seconds: a key pressed at any moment of that one. ⚠ AS OF ITS REPORT, BY ITS OWN CLOCK: by
    // the server's, somebody typing on a host whose clock is behind would look long gone, and the wake would type over them.
    if (clock.now - (touched + 1) * 1000 < WAKE_LIMITS.quietMs) return TYPED;
    // What the agent had: one it refused spaces the next one too, though nothing of it was typed.
    const went = rows.filter((row) => row.sentAt !== null && row.status !== "expired");
    const within = (ms: number) => (row: SessionDispatch): boolean => now - (row.sentAt?.getTime() ?? 0) < ms;
    if (went.some(within(WAKE_LIMITS.apartMs)) && (went.some(within(WAKE_LIMITS.readApartMs)) || !(await this.lastWasRead(ref, went)))) return TOO_SOON;
    // ⚠ A SESSION LEFT WITH A DRAFT REFUSES EVERY TRY, AND EACH IS A ROW AND AN AUDIT ENTRY. A new note or a person's typing begins anew.
    const since = Math.max(newest.createdAt.getTime(), touched === 0 ? 0 : clock.toServer(touched * 1000));
    const refused = went.filter((row) => typedNothing(row) && row.createdAt.getTime() > since);
    if (refused.some(within(Math.min(WAKE_LIMITS.refusedApartMs, WAKE_LIMITS.apartMs * 2 ** (refused.length - 1))))) return TOO_SOON;
    const typing = went.filter((row) => !typedNothing(row));
    // One the agent refused because the number was another session's was heard by nobody either: it is none of the count.
    const heard = typing.filter((row) => !forAnother(row));
    if (heard.length < WAKE_LIMITS.untilTyped || !heard.some(within(WAKE_LIMITS.spentApartMs))) return null;
    const typed = await this.typedAt(ref, activity, clock, typing);
    return heard.filter((row) => row.createdAt.getTime() > typed).length >= WAKE_LIMITS.untilTyped ? SPENT : null;
  }

  /**
   * Whether the last of these wakes did what it was for: the note it was for was read since. Then the next
   * one need not wait for its reader; an older note still unread has its own time (`dueAt`). One the agent refused did nothing.
   */
  private async lastWasRead(ref: NoteSessionRef, went: readonly SessionDispatch[]): Promise<boolean> {
    const last = went[0];
    if (!last || typedNothing(last) || forAnother(last)) return false;
    // The newest one unread then, as the wake was made for (`wake`). A row does not name it.
    const then = { ...ref, senderKind: In([...WAKING]), createdAt: LessThanOrEqual(last.createdAt) };
    const [note] = await this.repos.notes.find({ where: [{ ...then, readAt: IsNull() }, { ...then, readAt: MoreThanOrEqual(last.createdAt) }], order: { createdAt: "DESC", id: "DESC" }, take: 1 });
    return note !== undefined && note.readAt !== null;
  }

  /**
   * The session's wakes, newest first, but `except`. Kept as long as any dispatch row (30 days). `createdAt`: those meant for an
   * earlier tmux session with the number are not this one's.
   */
  private async wakes(ref: NoteSessionRef, createdAt: number | null, except?: string): Promise<SessionDispatch[]> {
    const rows = await this.repos.dispatches.find({
      where: { hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, via: "note", ...(except ? { id: Not(except) } : {}) },
      order: { createdAt: "DESC", id: "DESC" },
      take: 100,
    });
    return rows.filter((row) => !anotherSession(row.request?.sessionCreatedAt, createdAt));
  }

  /**
   * When a person last typed or answered a question there, in ms by the server's clock; 0 when nobody is known to have.
   * ⚠ AN OLDER AGENT CAN REPORT PDMUX'S OWN PROMPT AS A PERSON'S (`own-prompt.ts`): taken for one, each wake would start
   * the count over. Nor does a wake whose answer was lost (`sent`, whatever became of it): its sentence may be what the
   * host reports. An answer in the time of keys pdmux pressed for a run is not a person's either. A person who typed in
   * that very time counts with their next key.
   */
  private async typedAt(ref: NoteSessionRef, activity: MuxActivity, clock: ReportClock, sent: readonly SessionDispatch[]): Promise<number> {
    const personAt = async (reported: number | undefined, answer: boolean): Promise<number> => {
      if (reported === undefined) return 0;
      const at = clock.toServer(reported * 1000);
      // pdmux's own times are the server's. The second as the host wrote it is asked too: a report that took a moment to
      // arrive moves the other one out of the request it belongs to.
      for (const second of new Set([reported, Math.floor(at / 1000)])) {
        if (sent.some((row) => whileSent(row, second)) || (await submittedByPdmux(this.repos.dispatches, ref.hostId, ref, second))) return 0;
        if (answer && (await answeredByPdmux(this.repos.dispatches, ref.hostId, ref, second))) return 0;
      }
      return at;
    };
    return Math.max(await personAt(activity.humanInputAt, false), await personAt(activity.humanAnswerAt, true));
  }
}

/**
 * The waiting notes that may wake a session with these switches. ⚠ BY THE DEFAULT, NONE THAT WAITED BEFORE IT BEGAN TO
 * HOLD: not from before the upgrade (`wakesByDefault`), and not from before somebody switched it on (`wake-default.ts`).
 * Every idle session with an old note would start to work at once. Where a person chose for the session, all of them may.
 */
async function wakingNotes(switches: SwitchState, waiting: readonly WaitingNote[], defaultSince: () => Promise<WakeDefaultSince>): Promise<readonly WaitingNote[]> {
  if (!switches.wakeOnNotes) return [];
  if (switches.wakeOnNotesFrom === "session") return waiting;
  const byDefault = waiting.filter((note) => note.wakesByDefault);
  if (byDefault.length === 0) return [];
  const { wake, input } = await defaultSince();
  const since = switches.enabledFrom === "organization" ? Math.max(wake, input) : wake;
  return byDefault.filter((note) => note.createdAt.getTime() > since);
}

/**
 * What the agent answers before its first key. ⚠ ONLY THESE: a change of the screen or of the foreground program is also
 * found at the Enter, with the sentence in the input box by then.
 */
const TYPED_NOTHING: ReadonlySet<string> = new Set([
  "NOT_READY", "NOT_JUDGED", "DISPATCH_DISABLED", "DISPATCH_UNSUPPORTED", "SESSION_ENGINE_UPDATE_REQUIRED", "SEND_EMPTY", "SEND_TOO_LONG", "SEND_MULTILINE_UNMARKED",
]);

/**
 * Whether a wake typed nothing: taken back before it went out, or refused by an agent that did not touch the session. It
 * tells no note and is none of the count. One whose answer was lost or unconfirmed may have typed.
 */
function typedNothing(row: SessionDispatch): boolean {
  // `expired`: never sent, or sent back to the queue by an answer that says nothing reached the session.
  return row.status === "expired" || (row.status === "refused" && (row.sentAt === null || TYPED_NOTHING.has(row.code ?? "")));
}

/** Whether the agent refused it because another session has the number now. */
function forAnother(row: SessionDispatch): boolean {
  return row.status === "refused" && row.code === MAY_BE_ANOTHER;
}

/** These times in order, with those that are one telling as one. */
function apart(at: readonly number[]): number[] {
  const told: number[] = [];
  for (const each of [...at].sort((a, b) => a - b)) if (told.length === 0 || each - told.at(-1)! >= SAME_TELLING_MS) told.push(each);
  return told;
}

/** When a note told at these times may be told again. */
function dueAfter(at: readonly number[]): number {
  const told = apart(at);
  const last = told.at(-1);
  return last === undefined ? 0 : last + (WAKE_LIMITS.againMs[told.length - 1] ?? Infinity);
}

/** An AI CLI at its prompt with no subagent at work. */
function isIdle(activity: MuxActivity | undefined): activity is MuxActivity {
  return activity?.state === "idle" && backgroundLeft(activity, "agents") === 0;
}
