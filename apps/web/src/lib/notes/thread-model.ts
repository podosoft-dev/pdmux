import { NOTE_LIMITS } from "@pdmux/core";
import type { Messages } from "#lib/i18n/messages.js";
import { fmt } from "#lib/i18n/index.js";
import type { Note, NoteEnd, NotePage, NoteSessionRef } from "./types";

/**
 * Exchanged notes as the screens draw them: who the two ends are and what happened to a note.
 * Pure: the components only place what this says.
 */

/** A session end with an id the routes can be asked about. */
type SeenSession = Extract<NoteEnd, { hidden: false }>;

const hiddenEnd = (end: NoteEnd): boolean => end.kind === "session" && end.hidden;
const seenSession = (end: NoteEnd): SeenSession | null => (end.kind === "session" && !end.hidden ? end : null);

/** What an end is filed under: the server's key. Every session this person cannot see is one end, as how many there are is not told. */
export const endKey = (end: NoteEnd): string => ("key" in end ? end.key : "hidden");

/** The session an end is, as the routes name it; null for an end they cannot be asked about. */
function endRef(end: NoteEnd): (NoteSessionRef & { endedAt?: string }) | null {
  const session = seenSession(end);
  if (!session?.hostId || !session.backend || !session.sessionKey) return null;
  return {
    hostId: session.hostId,
    backend: session.backend,
    ...(session.backend === "native" ? { sessionId: session.sessionKey } : { tmuxId: session.sessionKey }),
    ...(session.endedAt ? { endedAt: session.endedAt } : {}),
  };
}

/** A session that runs, so a note can be left for it; null for any other end. */
export function runningRef(end: NoteEnd): NoteSessionRef | null {
  const session = seenSession(end);
  return session && !session.ended ? endRef(end) : null;
}

/** Newest first, ties by id, as the server orders them. */
export const newerFirst = (a: Pick<Note, "createdAt" | "id">, b: Pick<Note, "createdAt" | "id">): number =>
  b.createdAt === a.createdAt ? (b.id > a.id ? 1 : -1) : b.createdAt > a.createdAt ? 1 : -1;

/** The notes of both lists once each, oldest first. The later list wins: it was read later. */
export function mergeNotes<T extends Note>(...lists: readonly (readonly T[])[]): T[] {
  const byId = new Map<string, T>();
  for (const list of lists) for (const note of list) byId.set(note.id, note);
  return [...byId.values()].sort((a, b) => -newerFirst(a, b));
}

const DAY_MS = 86_400_000;

/** Whether the server would still give the note at the time of this answer: as `READABLE_SQL` has it. */
export const stillKept = (note: Note, { asOf, retentionDays }: Pick<NotePage, "asOf" | "retentionDays">): boolean =>
  note.deliverable || Date.parse(note.createdAt) > Date.parse(asOf) - retentionDays * DAY_MS;

/**
 * What notes read again say of their ends, put on the notes that were not. ⚠ A SESSION THAT ENDS GETS ANOTHER KEY, on
 * all its notes at once: with some of them still under the old one, it would be two senders in the list to filter by.
 */
export function sameEnds(pairs: readonly (readonly [before: Note | undefined, after: Note])[]): <T extends Note>(note: T) => T {
  const now = new Map<string, NoteEnd>();
  for (const [before, after] of pairs) {
    if (!before) continue;
    for (const side of ["from", "to"] as const) if (endKey(before[side]) !== endKey(after[side])) now.set(endKey(before[side]), after[side]);
  }
  const put = (end: NoteEnd): NoteEnd => {
    const [was, is] = [seenSession(end), seenSession(now.get(endKey(end)) ?? end)];
    return was && is && was !== is ? { ...was, key: is.key, ended: is.ended, endedAt: is.endedAt } : end;
  };
  return (note) => (now.size === 0 ? note : { ...note, from: put(note.from), to: put(note.to) });
}

/** What became of a note. Nothing a session can no longer receive is said to be waiting. */
export type NoteFate =
  | { kind: "read"; at: string }
  | { kind: "marked"; at: string }
  | { kind: "waiting" }
  | { kind: "ended" }
  | { kind: "expired" }
  | { kind: "pushed" }
  | { kind: "unread" };

export function noteFate(note: Note, now: number): NoteFate {
  // "marked" only when the server says a person did it; an old row that does not say is read, no more.
  if (note.readAt) return { kind: note.readBy === "person" ? "marked" : "read", at: note.readAt };
  const expired = now - Date.parse(note.createdAt) >= NOTE_LIMITS.ttlSec * 1000;
  if (note.deliverable && !expired) return { kind: "waiting" };
  // The other organization's session: whether it ended is not ours to say.
  if (hiddenEnd(note.to)) return { kind: expired ? "expired" : "unread" };
  if (seenSession(note.to)?.ended) return { kind: "ended" };
  return { kind: expired ? "expired" : "pushed" };
}

type EndCopy = Pick<Messages["notes"], "hiddenSession" | "fromPdmux" | "endedSession" | "kindPerson" | "kindRun" | "kindOverlap">;

/** An end's name, its host when it has one, and the chip that says what it is when it is not a running session. */
export function endWords(end: NoteEnd, copy: EndCopy): { name: string; host: string | null; chip: string | null } {
  const session = seenSession(end);
  if (session) return { name: session.name, host: session.hostLabel, chip: session.ended ? copy.endedSession : null };
  if (end.kind === "pdmux") return { name: copy.fromPdmux, host: null, chip: copy.kindOverlap };
  if (end.kind === "session") return { name: copy.hiddenSession, host: null, chip: null };
  return { name: end.name, host: null, chip: end.kind === "run" ? copy.kindRun : copy.kindPerson };
}

type KeptCopy = Pick<Messages["notes"], "kept" | "keptOne" | "keptNone">;

/** How long notes are kept, as the organization's setting has it. */
export function keptWords(days: number, copy: KeptCopy): string {
  if (days === 0) return copy.keptNone;
  return days === 1 ? copy.keptOne : fmt(copy.kept, { days });
}

/** `n` of something, with the catalogue's own sentence for one. */
export function counted(n: number, one: string, many: string): string {
  return n === 1 ? one : fmt(many, { n });
}
