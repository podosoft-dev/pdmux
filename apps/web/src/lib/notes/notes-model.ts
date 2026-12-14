import { cleanNoteText, NOTE_LIMITS, noteTextProblem, type TerminalSlot } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { NoteCount, NoteSessionRef, NoteView } from "./types";

/**
 * A session as the notes routes name it, or null when the slot has no stable id: a tmux session
 * is named by its id ($3), never by its name, which can change; a native one by its session id.
 */
export function noteRef(slot: Pick<TerminalSlot, "hostId" | "backend" | "sessionId" | "tmuxId">): NoteSessionRef | null {
  if (slot.backend === "native") return slot.sessionId ? { hostId: slot.hostId, backend: "native", sessionId: slot.sessionId } : null;
  return slot.tmuxId ? { hostId: slot.hostId, backend: "tmux", tmuxId: slot.tmuxId } : null;
}

/** The key a count is filed under: host, backend and the session's id. */
export function noteKey(ref: NoteSessionRef): string {
  return `${ref.hostId}/${ref.backend}/${ref.backend === "native" ? ref.sessionId : ref.tmuxId}`;
}

export function countsByKey(counts: readonly NoteCount[]): Map<string, NoteCount> {
  return new Map(counts.map((count) => [`${count.hostId}/${count.backend}/${count.sessionKey}`, count]));
}

/** The unread notes of the slot's session; 0 when it has none or cannot be named. */
export function unreadFor(counts: ReadonlyMap<string, NoteCount>, slot: Pick<TerminalSlot, "hostId" | "backend" | "sessionId" | "tmuxId">): number {
  const ref = noteRef(slot);
  return ref ? (counts.get(noteKey(ref))?.unread ?? 0) : 0;
}

/** Who left a note, in the panel's words: a person by name, a session or a run as one, pdmux as itself. */
export function noteFromWords(from: NoteView["from"], copy: Pick<Messages["notes"], "fromSession" | "fromRun" | "fromPdmux">): string {
  if (from.kind === "pdmux") return copy.fromPdmux;
  if (from.kind === "run") return fmt(copy.fromRun, { name: from.name });
  return from.kind === "session" ? fmt(copy.fromSession, { name: from.name }) : from.name;
}

/** What stops the draft from being sent, as the server would count it (after cleaning); "" when nothing. */
export function noteDraftProblem(draft: string, copy: Pick<Messages["notes"], "tooLong" | "tooManyLines">): { empty: boolean; message: string } {
  const problem = noteTextProblem(cleanNoteText(draft));
  if (!problem || problem.code === "NOTE_EMPTY") return { empty: problem !== null, message: "" };
  return { empty: false, message: problem.code === "NOTE_TOO_LONG" ? fmt(copy.tooLong, { max: NOTE_LIMITS.text }) : fmt(copy.tooManyLines, { max: NOTE_LIMITS.lines }) };
}

/** A refused send, in the person's language; the server's sentence is English. */
export function noteSendFailure(cause: unknown, copy: Pick<Messages["notes"], "acceptingOff" | "rateLimited" | "peopleFull" | "sessionGone" | "tooLong" | "tooManyLines" | "sendFailed">): string {
  const code = cause instanceof ApiError ? cause.code : "";
  if (code === "NOTE_TARGET_OFF") return copy.acceptingOff;
  if (code === "NOTE_RATE_LIMITED") return copy.rateLimited;
  if (code === "NOTE_PEOPLE_FULL") return fmt(copy.peopleFull, { max: NOTE_LIMITS.fromPeople });
  if (code === "NOTE_SESSION_NOT_FOUND") return copy.sessionGone;
  if (code === "NOTE_TOO_LONG") return fmt(copy.tooLong, { max: NOTE_LIMITS.text });
  if (code === "NOTE_TOO_MANY_LINES") return fmt(copy.tooManyLines, { max: NOTE_LIMITS.lines });
  return copy.sendFailed;
}
