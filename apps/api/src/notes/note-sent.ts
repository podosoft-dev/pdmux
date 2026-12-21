import { NOTE_LIMITS, cutText, hookReadings, versionAtLeast } from "@pdmux/core";
import type { LocalNoteReceiver, MuxSession } from "@pdmux/protocol";
import { In, IsNull, type FindOptionsWhere, type Repository } from "typeorm";

import { anotherSession } from "../automation/same-session";
import { AppException } from "../common/app-exception";
import { isDeliverable } from "./note-lifetime";
import { sessionOfSenderKey, sessionSenderKey, type NoteSessionRef } from "./note-session";
import type { SessionNote } from "./session-note.entity";

/**
 * What a session learns about the notes it SENT (`docs/SESSION-NOTES.md` §5): how the receiver was
 * when it took one, what became of each, and which session a reply goes to.
 *
 * ⚠ A SENDER SEES ITS OWN NOTES AND NOTHING ELSE OF THE RECEIVER. Every query here starts from the
 * sender's key, and no answer carries a text, a count or another sender's note.
 */

/** What became of a sent note. The web says the same of it, in its own words (`noteFate` there). */
export type SentFate = "waiting" | "read" | "marked" | "ended" | "expired" | "replaced";

export interface SentNote {
  id: string;
  toName: string;
  toHost: string;
  createdAt: string;
  fate: SentFate;
  /** When that happened; null while it waits. */
  at: string | null;
}

/** The first agent whose Claude Code hook asks for a session's notes. */
const NOTE_HOOK_AGENT_VERSION = "0.1.49";

/** What tells a sender how a receiver's host was. */
export interface ReceiverHost {
  label: string;
  hookState?: unknown;
  agentVersion?: string | null;
  os?: string | null;
}

/**
 * Whether the program in `session` hears of a note without looking for it. ⚠ TRUE ONLY WHERE IT IS
 * KNOWN: pdmux's hook in Claude Code is the one thing that tells, so the program is Claude Code, the
 * hook ran in THIS session, and nothing the host reports says that a part of the hooks is missing or
 * reaches no session.
 *
 * ⚠ THE HOST'S HOOKS ALONE ARE NOT ENOUGH. Claude Code reads its hooks when it starts, so one that was
 * running when they were installed, or was started without them, hears of nothing on a host that has
 * them. `conversation` is there only once a hook of this process has reported, and the first one runs
 * at the start. It also answers for hooks that only a project's settings hold, which the host reads as
 * `absent`.
 */
export function hearsOfNotes(host: ReceiverHost, session: MuxSession): boolean {
  if (session.activity?.profile !== "claude" || !session.activity.conversation || host.os === "windows") return false;
  if (versionAtLeast(host.agentVersion, NOTE_HOOK_AGENT_VERSION) === false) return false;
  const claude = (hookReadings(host.hookState, null) ?? []).find((reading) => reading.id === "claude");
  return (claude?.kind === "installed" || claude?.kind === "absent") && claude.reason !== "no-signal";
}

/** The receiver as its host last reported it. `name` and `hostLabel` are fit to print already. */
export function receiverOf(host: ReceiverHost, session: MuxSession, shown: { name: string; hostLabel: string }, connected: boolean): LocalNoteReceiver {
  const state = session.activity?.state;
  return { ...shown, ...(state ? { state: cutText(state, 16) } : {}), connected, told: hearsOfNotes(host, session) };
}

/** The same order as the web's: a reading first, then whether it can still come, then why not. */
function fateOf(row: SessionNote, now: number): { fate: SentFate; at: Date | null } {
  // "marked" only when a person did it; an old row that does not say who is read, no more.
  if (row.readAt) return { fate: row.readBy === "person" ? "marked" : "read", at: row.readAt };
  if (isDeliverable(row, now)) return { fate: "waiting", at: null };
  if (row.sessionEndedAt) return { fate: "ended", at: row.sessionEndedAt };
  // A delivery that was ended early carries the time it was ended (`endDelivery`).
  const ranOut = row.expiresAt.getTime() >= row.createdAt.getTime() + NOTE_LIMITS.ttlSec * 1000;
  return { fate: ranOut ? "expired" : "replaced", at: row.expiresAt };
}

/**
 * The notes the session that runs under this id now has sent, newest first, or the ones `ids` names.
 * An id that is not one of them is left out, whoever sent it. `more` counts the ones past `limit`.
 */
export async function readSent(
  notes: Repository<SessionNote>,
  reading: { organizationId: string; now: number },
  sender: NoteSessionRef,
  ids: readonly string[] | undefined,
  limit: number,
  current: FindOptionsWhere<SessionNote>,
): Promise<{ notes: SentNote[]; more: number }> {
  const where: FindOptionsWhere<SessionNote> = {
    ...current,
    organizationId: reading.organizationId, senderKind: "session", senderKey: sessionSenderKey(sender), senderEndedAt: IsNull(),
    ...(ids ? { id: In([...ids]) } : {}),
  };
  const [rows, total] = await notes.findAndCount({
    where,
    // The label alone of the host: its row carries its whole last report.
    relations: { host: true },
    select: { id: true, sessionKey: true, sessionName: true, sessionEndedAt: true, createdAt: true, readAt: true, readBy: true, expiresAt: true, host: { id: true, label: true } },
    order: { createdAt: "DESC", id: "DESC" },
    take: limit,
  });
  return {
    notes: rows.map((row): SentNote => {
      const { fate, at } = fateOf(row, reading.now);
      return {
        id: row.id,
        toName: row.sessionName ?? row.sessionKey,
        toHost: row.host?.label ?? "",
        createdAt: row.createdAt.toISOString(),
        fate,
        at: at?.toISOString() ?? null,
      };
    }),
    more: Math.max(0, total - rows.length),
  };
}

/** Who left a note, for the refusal of a reply to it. */
const NOT_A_SESSION = {
  person: "A person left that note, and a person reads no notes. Say it in the session instead.",
  run: "A workflow run left that note, and a run reads no notes.",
  pdmux: "pdmux left that note itself, and nothing reads an answer to it.",
} as const;

/**
 * The session a reply to `noteId` goes to: the one that sent it. ⚠ ONLY A NOTE `receiver` RECEIVED,
 * AND ONLY WHILE ITS SENDER RUNS: a tmux id is used again, so a note from an ended session names
 * nobody, and a name never decides. `receiver` is the session that runs under its id now: a note an
 * earlier one received is not this one's to answer.
 */
export async function replyTo(
  notes: Repository<SessionNote>, organizationId: string, receiver: NoteSessionRef, noteId: string,
  timeOf: (ref: NoteSessionRef) => Promise<number | null>,
): Promise<NoteSessionRef> {
  const row = await notes.findOne({ where: { id: noteId, organizationId, hostId: receiver.hostId, backend: receiver.backend, sessionKey: receiver.sessionKey, sessionEndedAt: IsNull() } });
  if (!row || (row.sessionCreatedAt !== null && anotherSession(row.sessionCreatedAt, await timeOf(receiver)))) {
    throw new AppException("NOTE_NOT_FOUND", "This session received no note with that id, or it is no longer kept.", 404);
  }
  if (row.senderKind !== "session") throw new AppException("NOTE_REPLY_NOT_SESSION", NOT_A_SESSION[row.senderKind], 409);
  const sender = sessionOfSenderKey(row.senderKey);
  if (!sender || row.senderEndedAt || (row.senderSessionCreatedAt !== null && anotherSession(row.senderSessionCreatedAt, await timeOf(sender)))) {
    throw new AppException("NOTE_SESSION_NOT_FOUND", "The session that left that note has ended; nothing was sent.", 404);
  }
  return sender;
}
