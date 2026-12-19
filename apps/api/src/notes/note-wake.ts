import { backgroundLeft } from "@pdmux/core";
import type { MuxActivity, MuxSession } from "@pdmux/protocol";
import { createHash } from "node:crypto";
import { IsNull, Not, type Repository } from "typeorm";

import type { AuditEntry } from "../audit/audit-events";
import { isUniqueViolation } from "../automation/automation-slots";
import { noteLine } from "../automation/note-line";
import { submittedByPdmux, whileSent } from "../automation/own-prompt";
import type { SessionAutomation } from "../automation/session-automation.entity";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import { sessionKeyOf, type DispatchCaller, type NoteHold, type SessionDispatchService } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import { ProductLogger } from "../logging/product-logger";
import { deliverableAt } from "./note-lifetime";
import { NOTES_READ, type NoteLineHosts } from "./note-nudge";
import { sessionSenderKey, type NoteSessionRef } from "./note-session";
import { noteSessionOf, waitingNotes, type NoteBeatHost, type WaitingNote } from "./note-waiting";
import type { SessionNote, SessionNoteMute } from "./session-note.entity";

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

/** Who a wake is recorded as: pdmux, under the switch a person turned on (the audit has who). */
const PDMUX: DispatchCaller = { id: "pdmux", name: "pdmux", via: "note" };

const SWITCHED_OFF: NoteHold = { code: "WAKE_OFF", message: "Notes no longer wake this session, so nothing was sent" };
const NOT_IDLE: NoteHold = { code: "WAKE_NOT_IDLE", message: "The session was not idle any more, so nothing was sent" };
const TYPED: NoteHold = { code: "WAKE_TYPED", message: "Somebody typed in the session a moment ago, so nothing was sent" };
const TOO_SOON: NoteHold = { code: "WAKE_TOO_SOON", message: "Another wake of this session went out a moment ago, so nothing was sent" };
const SPENT: NoteHold = { code: "WAKE_LIMIT", message: "This session was woken as often as it may be until somebody types there, so nothing was sent" };

/**
 * One id per newest note, so two processes that wake a session for the same note write one row: the second insert is
 * refused. A UUID made of a hash, as the column and the agent's frame want one.
 */
export function wakeId(noteId: string): string {
  const hex = createHash("sha256").update(`pdmux note wake|${noteId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Wakes a session for its notes, where a person turned that on (`session_automations.wakeOnNotes`): types pdmux's one
 * sentence into an idle CLI, as the person's button does.
 *
 * ⚠ TWO SESSIONS CAN WRITE TO EACH OTHER WITH NOBODY THERE, so every bound is here and none is the sender's:
 * `WAKE_LIMITS`, one wake for all the notes that wait, and never two for one note.
 *
 * ⚠ EVERY BOUND IS READ FROM THE STORED ROWS (`session_dispatches`, `via` `note`), so a restart changes none of them,
 * and each is judged twice: when a beat is read, and again when the row goes out (`look`). There one session's rows
 * are taken one after another, so of two processes' wakes the second one's reads that the first went out.
 *
 * ⚠ THE COUNT STARTS OVER ONLY WHEN THE HOST REPORTS A PERSON'S TYPING. Turning the switch off and on does not; a tmux
 * id used again by a new session inherits it until somebody types there. Both err towards not waking.
 */
export class NoteWake {
  private readonly logger = new ProductLogger(NoteWake.name);
  /** Per host and session with the switch on: since when it was idle at the last beat. */
  private readonly idle = new Map<string, Map<string, number>>();

  constructor(
    private readonly repos: { notes: Repository<SessionNote>; mutes: Repository<SessionNoteMute>; dispatches: Repository<SessionDispatch>; automations: Repository<SessionAutomation> },
    private readonly hosts: NoteLineHosts,
    private readonly dispatches: Pick<SessionDispatchService, "submit">,
    private readonly audit: (entry: AuditEntry) => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  async noteHeartbeat(host: NoteBeatHost, sessions: readonly MuxSession[]): Promise<void> {
    const on = await this.repos.automations.find({ where: { hostId: host.id, organizationId: host.organizationId, wakeOnNotes: true } });
    const before = this.idle.get(host.id);
    const idle = new Map<string, number>();
    if (on.length > 0) this.idle.set(host.id, idle);
    else this.idle.delete(host.id);
    const switched = new Set(on.map(sessionSenderKey));
    const now = this.now();
    for (const session of sessions) {
      const ref = noteSessionOf(host.id, session);
      const key = ref === null ? "" : sessionSenderKey(ref);
      if (ref === null || !switched.has(key) || !isIdle(session.activity)) continue;
      const earlier = before?.get(key);
      const since = session.activity.since !== undefined ? session.activity.since * 1000 : earlier ?? now;
      idle.set(key, since);
      // Two beats that show one and the same idle time, and long enough.
      if (earlier !== since || now - since < WAKE_LIMITS.idleMs) continue;
      await this.wake(host, ref, session.activity, now);
    }
  }

  private async wake(host: NoteBeatHost, ref: NoteSessionRef, activity: MuxActivity, now: number): Promise<void> {
    const waiting = await waitingNotes(this.repos.notes, host.organizationId, host.id, now, ref);
    const newest = waiting.at(-1);
    if (!newest) return;
    const rows = await this.wakes(ref);
    // One on its way covers what waits. After it, only a note that came later is news.
    if (rows.some((row) => row.status === "queued" || row.status === "sent")) return;
    if ((await this.held(ref, activity, waiting, rows, rows, now)) !== null) return;
    const { hookState } = await this.hosts.get(host.organizationId, host.id, ref.backend === "native");
    // The sentence counts every unread note, as `pdmux-agent note list` will: a person's and pdmux's too.
    const unread = await this.repos.notes.count({ where: { organizationId: host.organizationId, ...ref, readAt: IsNull(), sessionEndedAt: IsNull(), ...deliverableAt(now) } });
    try {
      const row = await this.dispatches.submit({
        id: wakeId(newest.id),
        organizationId: host.organizationId,
        hostId: host.id,
        target: { backend: ref.backend, sessionKey: ref.sessionKey },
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
      if (error instanceof AppException || isUniqueViolation(error)) return;
      this.logger.warn(`Wake for notes failed host=${ref.hostId}: ${error instanceof Error ? error.name : "unknown"}`);
    }
  }

  /** The last look before a wake goes to the agent (`SessionDispatchService.setNoteLook`): every condition again, on what is stored now. */
  async look(row: SessionDispatch): Promise<NoteHold | null> {
    const ref: NoteSessionRef = { hostId: row.hostId, backend: row.backend, sessionKey: row.sessionKey };
    const now = this.now();
    if ((await this.repos.automations.count({ where: { ...ref, wakeOnNotes: true } })) === 0) return SWITCHED_OFF;
    const waiting = await waitingNotes(this.repos.notes, row.organizationId, row.hostId, now, ref);
    const host = await this.hosts.get(row.organizationId, row.hostId, row.backend === "native");
    const session = (host.lastHeartbeat?.sessions ?? []).find((candidate) => sessionKeyOf(candidate, ref.backend) === ref.sessionKey);
    if (!session || !isIdle(session.activity)) return waiting.length === 0 ? NOTES_READ : NOT_IDLE;
    const others = await this.wakes(ref, row.id);
    return this.held(ref, session.activity, waiting, others, others.filter((other) => other.sentAt !== null), now);
  }

  /** Why a session that is idle is not woken now, or null. `covering`: the wakes whose notes are dealt with. */
  private async held(ref: NoteSessionRef, activity: MuxActivity, waiting: readonly WaitingNote[], rows: readonly SessionDispatch[], covering: readonly SessionDispatch[], now: number): Promise<NoteHold | null> {
    const covered = Math.max(0, ...covering.map((row) => row.createdAt.getTime()));
    if (waiting.length === 0) return NOTES_READ;
    if (!waiting.some((note) => note.createdAt.getTime() > covered)) return TOO_SOON;
    if ((await this.repos.mutes.count({ where: { ...ref } })) > 0) return SWITCHED_OFF;
    const touched = Math.max(activity.humanInputAt ?? 0, activity.humanAnswerAt ?? 0);
    // The agent reports whole seconds: a key pressed at any moment of that one.
    if (now - (touched + 1) * 1000 < WAKE_LIMITS.quietMs) return TYPED;
    const sent = rows.filter((row) => row.sentAt !== null);
    if (sent.some((row) => now - row.createdAt.getTime() < WAKE_LIMITS.apartMs)) return TOO_SOON;
    const typed = await this.typedAt(ref, activity, sent);
    if (sent.filter((row) => row.createdAt.getTime() > typed).length >= WAKE_LIMITS.untilTyped) return SPENT;
    return null;
  }

  /** The session's wakes, newest first, but `except`. Kept as long as any dispatch row (30 days). */
  private wakes(ref: NoteSessionRef, except?: string): Promise<SessionDispatch[]> {
    return this.repos.dispatches.find({
      where: { hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, via: "note", ...(except ? { id: Not(except) } : {}) },
      order: { createdAt: "DESC" },
      take: 100,
    });
  }

  /**
   * When a person last typed there, in ms; 0 when nobody is known to have. ⚠ AN OLDER AGENT CAN REPORT PDMUX'S OWN
   * PROMPT AS A PERSON'S (`own-prompt.ts`): taken for one, each wake would start the count over. Nor does a wake whose
   * answer was lost (`sent`, whatever became of it): its sentence may be what the host reports. A person who typed in
   * that very time counts with their next key.
   */
  private async typedAt(ref: NoteSessionRef, activity: MuxActivity, sent: readonly SessionDispatch[]): Promise<number> {
    const typed = activity.humanInputAt;
    if (typed === undefined || sent.some((row) => whileSent(row, typed))) return 0;
    return (await submittedByPdmux(this.repos.dispatches, ref.hostId, ref, typed)) ? 0 : typed * 1000;
  }
}

/** An AI CLI at its prompt with no subagent at work. */
function isIdle(activity: MuxActivity | undefined): activity is MuxActivity {
  return activity?.state === "idle" && backgroundLeft(activity, "agents") === 0;
}
