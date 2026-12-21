import { backgroundLeft } from "@pdmux/core";
import type { MuxActivity, MuxSession } from "@pdmux/protocol";
import { createHash } from "node:crypto";
import { IsNull, Not, type Repository } from "typeorm";

import type { AuditEntry } from "../audit/audit-events";
import { isUniqueViolation } from "../automation/automation-slots";
import { noteLine } from "../automation/note-line";
import { submittedByPdmux, whileSent } from "../automation/own-prompt";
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
import { noteSessionOf, waitingBySession, waitingNotes, type NoteBeatHost, type WaitingNote } from "./note-waiting";
import type { SessionNote, SessionNoteMute } from "./session-note.entity";
import type { WakeDefaultSince } from "./wake-default";

/** The bounds of a wake (`docs/SESSION-NOTES.md` §9). */
export const WAKE_LIMITS = {
  /** The session has been idle this long, on two beats. */
  idleMs: 30_000,
  /** Nobody typed or answered there for this long. */
  quietMs: 2 * 60_000,
  /** Between two wakes of one session. */
  apartMs: 10 * 60_000,
  /** Wakes of one session until a person types there. */
  untilTyped: 3,
} as const;

/** Who a wake is recorded as: pdmux, under the session's switch or the organization's default (the audit has who changed either). */
const PDMUX: DispatchCaller = { id: "pdmux", name: "pdmux", via: "note" };

const SWITCHED_OFF: NoteHold = { code: "WAKE_OFF", message: "Notes no longer wake this session, so nothing was sent" };
const NOT_IDLE: NoteHold = { code: "WAKE_NOT_IDLE", message: "The session was not idle any more, so nothing was sent" };
const TYPED: NoteHold = { code: "WAKE_TYPED", message: "Somebody typed in the session a moment ago, so nothing was sent" };
const TOO_SOON: NoteHold = { code: "WAKE_TOO_SOON", message: "Another wake of this session went out a moment ago, so nothing was sent" };
const SPENT: NoteHold = { code: "WAKE_LIMIT", message: "This session was woken as often as it may be until somebody types there, so nothing was sent" };

interface IdleSession {
  /** Since when, in ms by the host's clock. */
  since: number;
  /** When the session was created (`creationTime`). */
  createdAt: number | null;
  /** The session's newest note, once a stored wake was seen to cover it: until a newer one comes, nothing has to be read. */
  covered: string | undefined;
}

/**
 * One id per newest note and session, so two processes that wake a session for the same note write one row: the second
 * insert is refused. `createdAt` (`creationTime`) tells a session from the next one with its key. A UUID made of a
 * hash, as the column and the agent's frame want one.
 */
export function wakeId(noteId: string, createdAt: number | null = null): string {
  const hex = createHash("sha256").update(`pdmux note wake|${noteId}${createdAt === null ? "" : `|${createdAt}`}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Wakes a session for its notes, where its switch or the organization's default says so (`session-switches.ts`): types
 * pdmux's one sentence into an idle CLI, as the person's button does.
 *
 * ⚠ TWO SESSIONS CAN WRITE TO EACH OTHER WITH NOBODY THERE, so every bound is here and none is the sender's:
 * `WAKE_LIMITS`, one wake for all the notes that wait, and never two for one note.
 *
 * ⚠ EVERY BOUND IS READ FROM THE STORED ROWS (`session_dispatches`, `via` `note`), so a restart changes none of them,
 * and each is judged twice: when a beat is read, and again when the row goes out (`look`). There one session's rows
 * are taken one after another, so of two processes' wakes the second one's reads that the first went out.
 *
 * ⚠ THE COUNT STARTS OVER ONLY WHEN THE HOST REPORTS A PERSON'S TYPING. Turning the switch off and on does not. Nor does
 * a new tmux session with the number of one that ended, where the host does not say when they were created: it inherits the
 * count until somebody types there. Both err towards not waking.
 */
export class NoteWake {
  private readonly logger = new ProductLogger(NoteWake.name);
  /** Per host and idle session, as the last beat left it. */
  private readonly idle = new Map<string, Map<string, IdleSession>>();

  constructor(
    private readonly repos: { notes: Repository<SessionNote>; mutes: Repository<SessionNoteMute>; dispatches: Repository<SessionDispatch> },
    private readonly hosts: NoteLineHosts,
    private readonly dispatches: Pick<SessionDispatchService, "submit" | "switches" | "switchesWhereInputGoes">,
    private readonly audit: (entry: AuditEntry) => Promise<void>,
    private readonly defaultSince: (organizationId: string) => Promise<WakeDefaultSince>,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * ⚠ THIS RUNS ON EVERY REPORT OF EVERY HOST, and every session takes a wake by default. So: no query while no session
   * was idle long enough, one while no note waits there, two more for the switches of all of them and two for since when
   * the default holds, and then only for a session with a note no wake has covered.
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
      const covered = anotherSession(earlier?.createdAt, createdAt) ? undefined : earlier?.covered;
      idle.set(key, { since, createdAt, covered });
      // Two beats that show one and the same idle time, and long enough.
      if (earlier?.since !== since || clock.now - since < WAKE_LIMITS.idleMs) continue;
      ready.push({ ref, key, activity: session.activity, createdAt });
    }
    if (idle.size > 0) this.idle.set(host.id, idle);
    else this.idle.delete(host.id);
    if (ready.length === 0) return;
    const waiting = waitingBySession(host.id, await waitingNotes(this.repos.notes, host.organizationId, host.id, now));
    const called = ready.flatMap((session) => {
      const newest = waiting.get(session.key)?.at(-1);
      return newest && newest.id !== idle.get(session.key)?.covered ? [{ ...session, newest }] : [];
    });
    const switchOf = called.length > 0 ? await this.dispatches.switchesWhereInputGoes(host.organizationId, host.id) : null;
    if (!switchOf) return;
    let began: Promise<WakeDefaultSince> | undefined;
    const since = (): Promise<WakeDefaultSince> => (began ??= this.defaultSince(host.organizationId));
    for (const { ref, key, activity, createdAt, newest } of called) {
      const notes = await wakingNotes(switchOf(ref), waiting.get(key) ?? [], since);
      const covered = await this.wake(host, { ...ref, createdAt }, activity, clock, notes, now);
      const seen = idle.get(key);
      if (covered && seen && notes.at(-1) === newest) seen.covered = newest.id;
    }
  }

  /**
   * Wakes the session for `waiting` if nothing holds it; true when a stored wake covers them all, which no later beat changes.
   * `createdAt`: when the session this report shows idle was created, which is the one that is woken and no later one.
   */
  private async wake(host: NoteBeatHost, { createdAt, ...ref }: NoteSessionRef & { createdAt: number | null }, activity: MuxActivity, clock: ReportClock, waiting: readonly WaitingNote[], now: number): Promise<boolean> {
    const newest = waiting.at(-1);
    if (!newest) return false;
    const rows = await this.wakes(ref, createdAt);
    if (newest.createdAt.getTime() <= coveredUntil(rows)) return true;
    // One on its way covers what waits. After it, only a note that came later is news.
    if (rows.some((row) => row.status === "queued" || row.status === "sent")) return false;
    if ((await this.held(ref, activity, clock, waiting, rows, rows, now)) !== null) return false;
    const { hookState } = await this.hosts.get(host.organizationId, host.id, ref.backend === "native");
    // The sentence counts every unread note, as `pdmux-agent note list` will: a person's and pdmux's too.
    const unread = await this.repos.notes.count({ where: { organizationId: host.organizationId, ...ref, readAt: IsNull(), sessionEndedAt: IsNull(), ...deliverableAt(now) } });
    try {
      const row = await this.dispatches.submit({
        id: wakeId(newest.id, createdAt),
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
      if (error instanceof AppException || isUniqueViolation(error)) return false;
      this.logger.warn(`Wake for notes failed host=${ref.hostId}: ${error instanceof Error ? error.name : "unknown"}`);
    }
    return false;
  }

  /** The last look before a wake goes to the agent (`SessionDispatchService.setNoteLook`): every condition again, on what is stored now. */
  async look(row: SessionDispatch): Promise<NoteHold | null> {
    const ref: NoteSessionRef = { hostId: row.hostId, backend: row.backend, sessionKey: row.sessionKey };
    const now = this.now();
    const switches = await this.dispatches.switches(row.organizationId, row.hostId, { backend: row.backend, sessionKey: row.sessionKey });
    if (!switches.wakeOnNotes) return SWITCHED_OFF;
    const waiting = await wakingNotes(switches, await waitingNotes(this.repos.notes, row.organizationId, row.hostId, now, ref), () => this.defaultSince(row.organizationId));
    const { session, clock } = await this.reported(row.organizationId, ref, now);
    if (!session || !isIdle(session.activity)) return waiting.length === 0 ? NOTES_READ : NOT_IDLE;
    const others = await this.wakes(ref, creationTime(session), row.id);
    return this.held(ref, session.activity, clock, waiting, others, others.filter((other) => other.sentAt !== null), now);
  }

  /**
   * Whether pdmux wakes the session for this note by itself, for the one who left it (`LocalNoteReceiver.wakes`); undefined when
   * it could not be read. Judged as a wake is, with the host's last report. ⚠ TRUE IS WHAT WILL BE, not what is now: the
   * thirty seconds of idling, a person's last key, the ten minutes between two wakes and a run that holds the session only
   * put it off. A session that waits for a person, or has no AI CLI in it, is woken by nobody until that changes. Where a
   * person switched the notes of a session off there is none to ask about: it is not taken.
   */
  async wakesFor(organizationId: string, ref: NoteSessionRef, noteId: string): Promise<boolean | undefined> {
    try {
      const now = this.now();
      const switchOf = await this.dispatches.switchesWhereInputGoes(organizationId, ref.hostId);
      if (!switchOf) return false;
      const waiting = await waitingNotes(this.repos.notes, organizationId, ref.hostId, now, ref);
      const waking = await wakingNotes(switchOf(ref), waiting, () => this.defaultSince(organizationId));
      if (!waking.some((note) => note.id === noteId)) return false;
      const { session, clock } = await this.reported(organizationId, ref, now);
      if (!session?.activity || !(session.activity.state === "idle" || session.activity.state === "busy")) return false;
      const sent = (await this.wakes(ref, creationTime(session))).filter((row) => row.sentAt !== null);
      return !(await this.spent(ref, session.activity, clock, sent));
    } catch (error: unknown) {
      this.logger.warn(`Whether a note wakes its session could not be read host=${ref.hostId}: ${error instanceof Error ? error.name : "unknown"}`);
      return undefined;
    }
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

  /** Why a session that is idle is not woken now, or null. `covering`: the wakes whose notes are dealt with. */
  private async held(ref: NoteSessionRef, activity: MuxActivity, clock: ReportClock, waiting: readonly WaitingNote[], rows: readonly SessionDispatch[], covering: readonly SessionDispatch[], now: number): Promise<NoteHold | null> {
    const covered = coveredUntil(covering);
    if (waiting.length === 0) return NOTES_READ;
    if (!waiting.some((note) => note.createdAt.getTime() > covered)) return TOO_SOON;
    if ((await this.repos.mutes.count({ where: { ...ref } })) > 0) return SWITCHED_OFF;
    const touched = Math.max(activity.humanInputAt ?? 0, activity.humanAnswerAt ?? 0);
    // The agent reports whole seconds: a key pressed at any moment of that one. ⚠ AS OF ITS REPORT, BY ITS OWN CLOCK: by
    // the server's, somebody typing on a host whose clock is behind would look long gone, and the wake would type over them.
    if (clock.now - (touched + 1) * 1000 < WAKE_LIMITS.quietMs) return TYPED;
    const sent = rows.filter((row) => row.sentAt !== null);
    if (sent.some((row) => now - row.createdAt.getTime() < WAKE_LIMITS.apartMs)) return TOO_SOON;
    return (await this.spent(ref, activity, clock, sent)) ? SPENT : null;
  }

  /**
   * Whether the session was woken as often as it may be until somebody types there; `sent`: its wakes that went out. One the
   * agent refused because the number was another session's is none: nothing was typed, and nobody there heard it.
   */
  private async spent(ref: NoteSessionRef, activity: MuxActivity, clock: ReportClock, sent: readonly SessionDispatch[]): Promise<boolean> {
    const heard = sent.filter((row) => !(row.status === "refused" && row.code === MAY_BE_ANOTHER));
    if (heard.length < WAKE_LIMITS.untilTyped) return false;
    const typed = await this.typedAt(ref, activity, clock, sent);
    return heard.filter((row) => row.createdAt.getTime() > typed).length >= WAKE_LIMITS.untilTyped;
  }

  /**
   * The session's wakes, newest first, but `except`. Kept as long as any dispatch row (30 days). `createdAt`: those meant for an
   * earlier tmux session with the number are not this one's.
   */
  private async wakes(ref: NoteSessionRef, createdAt: number | null, except?: string): Promise<SessionDispatch[]> {
    const rows = await this.repos.dispatches.find({
      where: { hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, via: "note", ...(except ? { id: Not(except) } : {}) },
      order: { createdAt: "DESC" },
      take: 100,
    });
    return rows.filter((row) => !anotherSession(row.request?.sessionCreatedAt, createdAt));
  }

  /**
   * When a person last typed there, in ms by the server's clock; 0 when nobody is known to have. ⚠ AN OLDER AGENT CAN REPORT PDMUX'S OWN
   * PROMPT AS A PERSON'S (`own-prompt.ts`): taken for one, each wake would start the count over. Nor does a wake whose
   * answer was lost (`sent`, whatever became of it): its sentence may be what the host reports. A person who typed in
   * that very time counts with their next key.
   */
  private async typedAt(ref: NoteSessionRef, activity: MuxActivity, clock: ReportClock, sent: readonly SessionDispatch[]): Promise<number> {
    if (activity.humanInputAt === undefined) return 0;
    const typed = clock.toServer(activity.humanInputAt * 1000);
    // pdmux's own times are the server's. The second as the host wrote it is asked too: a report that took a moment to
    // arrive moves the other one out of the request it belongs to.
    for (const second of new Set([activity.humanInputAt, Math.floor(typed / 1000)])) {
      if (sent.some((row) => whileSent(row, second)) || (await submittedByPdmux(this.repos.dispatches, ref.hostId, ref, second))) return 0;
    }
    return typed;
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

/** Until when the notes are dealt with by these wakes: the newest one's own time, 0 without any. */
function coveredUntil(rows: readonly SessionDispatch[]): number {
  return Math.max(0, ...rows.map((row) => row.createdAt.getTime()));
}

/** An AI CLI at its prompt with no subagent at work. */
function isIdle(activity: MuxActivity | undefined): activity is MuxActivity {
  return activity?.state === "idle" && backgroundLeft(activity, "agents") === 0;
}
