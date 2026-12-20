import { backgroundLeft } from "@pdmux/core";
import type { MuxActivity } from "@pdmux/protocol";

import { noteLine } from "../automation/note-line";
import { sessionKeyOf, type DispatchCaller, type NoteHold, type SessionDispatchService } from "../automation/session-dispatch.service";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import { AppException } from "../common/app-exception";
import type { Host } from "../hosts/host.entity";
import type { NoteSessionRef } from "./note-session";
import type { SessionNotesService } from "./session-notes.service";

/** What the two that put the sentence into a session read of a host. */
export interface NoteLineHosts {
  /** The scoped lookup (404 out of scope). */
  get(organizationId: string, id: string, native?: boolean): Promise<Pick<Host, "id" | "lastHeartbeat" | "lastSeenAt" | "hookState">>;
  /** When this process got the host's stored report, in ms; null until one came after a restart. */
  heartbeatReceivedAt(hostId: string): number | null;
}

/** The notes were read, or ran out, before the sentence went in. */
export const NOTES_READ: NoteHold = { code: "NOTES_READ", message: "No unread note waits in this session any more, so nothing was sent" };

/** How long the person waits for what came of it: as the other requests into a session, short of the web proxy's 30 s. */
const WAIT_MS = 20_000;

/** Two API servers' clocks differ by less. */
const CLOCK_MS = 2_000;

const NOT_SENT: NoteHold = { code: "NUDGE_NOT_SENT", message: "The session could not be reached in time, so nothing was sent" };

/** Why the sentence would not start a turn in a session that does this, by its host's last report; null when the agent may try. */
export function notReady(activity: MuxActivity | undefined): AppException | null {
  switch (activity?.state) {
    case "shell":
    case "program":
      return new AppException("NUDGE_NO_CLI", "No AI CLI runs in this session, so nothing there can read the notes.", 409);
    case "busy":
      return new AppException("NUDGE_SESSION_BUSY", "The session is working. It can be asked once it is idle.", 409);
    case "waiting":
      return new AppException("NUDGE_SESSION_ASKS", "The session asks a question. Answer it first.", 409);
    case "draft":
      return new AppException("NUDGE_SESSION_DRAFT", "Somebody is typing in this session, so nothing was sent.", 409);
    default:
      return backgroundLeft(activity, "agents") > 0
        ? new AppException("NUDGE_SESSION_BUSY", "The session's subagents are still working. It can be asked once they are done.", 409)
        : null;
  }
}

/**
 * "Ask it to read its notes": a person has pdmux type its one sentence about the notes (`automation/note-line.ts`) into
 * an idle session, as they could by hand. It passes the session's own automated-input switch and nothing else
 * (`isNoteNudge`); who may ask is the route's to decide (`notes.http.ts`).
 *
 * ⚠ THE REPORT IS SECONDS OLD, SO THE AGENT JUDGES AGAIN. It looks at the session, types only into an idle CLI with
 * an empty box, and answers `NOT_READY` otherwise: a draft begun a moment ago is never typed into.
 */
export class NoteNudge {
  constructor(
    private readonly notes: Pick<SessionNotesService, "list">,
    private readonly hosts: NoteLineHosts,
    private readonly dispatches: Pick<SessionDispatchService, "submit" | "waitFor" | "withdraw">,
    private readonly waitMs = WAIT_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records and queues it, or says why not. */
  async ask(organizationId: string, ref: NoteSessionRef, caller: DispatchCaller): Promise<SessionDispatch> {
    const host = await this.hosts.get(organizationId, ref.hostId, ref.backend === "native");
    const session = (host.lastHeartbeat?.sessions ?? []).find((candidate) => sessionKeyOf(candidate, ref.backend) === ref.sessionKey);
    if (!session) throw new AppException("NOTE_SESSION_NOT_FOUND", "The session is not in its host's last report.", 404);
    const { unread } = await this.notes.list(organizationId, ref, { unreadOnly: true, limit: 0 });
    if (unread === 0) throw new AppException("NUDGE_NOTHING_UNREAD", "No unread note waits in this session.", 409);
    const refusal = notReady(session.activity);
    if (refusal) throw refusal;
    return this.dispatches.submit({
      organizationId,
      hostId: ref.hostId,
      target: { backend: ref.backend, sessionKey: ref.sessionKey },
      action: "send",
      request: { text: noteLine(unread, host.hookState?.bin), submit: true },
      caller,
      noteNudge: true,
    });
  }

  /**
   * What came of it. ⚠ ONE THAT DID NOT GO OUT WHILE THE PERSON WAITED IS TAKEN BACK: it would otherwise go in minutes
   * later, when they have done something else there.
   */
  async outcome(organizationId: string, id: string): Promise<SessionDispatch> {
    const row = await this.dispatches.waitFor(organizationId, id, this.waitMs);
    if (row.status !== "queued") return row;
    return this.dispatches.withdraw(organizationId, id, NOT_SENT.code, NOT_SENT.message);
  }

  /**
   * The last look before it goes to the agent (`SessionDispatchService.setNoteLook`).
   *
   * ⚠ NOT ONCE THE PERSON HAS STOPPED WAITING. `outcome` takes such a row back, but only in the process that had the
   * request: after a restart nobody does, and the queue keeps a row for minutes.
   */
  async look(row: SessionDispatch): Promise<NoteHold | null> {
    if (this.now() - row.createdAt.getTime() > this.waitMs + CLOCK_MS) return NOT_SENT;
    const ref = { hostId: row.hostId, backend: row.backend, sessionKey: row.sessionKey };
    const { unread } = await this.notes.list(row.organizationId, ref, { unreadOnly: true, limit: 0 });
    return unread === 0 ? NOTES_READ : null;
  }
}
