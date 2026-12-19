import { NOTE_LIMITS } from "@pdmux/core";
import type { Messages } from "#lib/i18n/messages.js";
import { fmt } from "#lib/i18n/index.js";
import type { Note, NoteEnd, NoteExchange, NoteSessionRef } from "./types";

/**
 * Exchanged notes as the screens draw them: who the two ends are, which notes belong to one pair,
 * and what happened to a note. Pure: the components only place what this says.
 */

/** A session end with an id the routes can be asked about. */
type SeenSession = Extract<NoteEnd, { hidden: false }>;

const hiddenEnd = (end: NoteEnd): boolean => end.kind === "session" && end.hidden;
const seenSession = (end: NoteEnd): SeenSession | null => (end.kind === "session" && !end.hidden ? end : null);

/** What an end is filed under: the server's key. Every session this person cannot see is one end, as how many there are is not told. */
export const endKey = (end: NoteEnd): string => ("key" in end ? end.key : "hidden");

/** The session an end is, as the routes name it; null for an end they cannot be asked about. */
export function endRef(end: NoteEnd): (NoteSessionRef & { endedAt?: string }) | null {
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

/** Sessions first, then a session that cannot be seen, a run, a person and pdmux. */
const RANK = { session: 0, run: 2, person: 3, pdmux: 4 } as const;
const rank = (end: NoteEnd): number => (hiddenEnd(end) ? 1 : RANK[end.kind]);

/** What two ends of one rank are put in order by: a session keeps its place when it ends, though its key is another then. */
const place = (end: NoteEnd): string => {
  const session = seenSession(end);
  return session?.hostId ? `${session.hostId}/${session.backend}/${session.sessionKey}/${session.endedAt ?? ""}` : endKey(end);
};

/** A pair's two ends in one order, whichever of them wrote last: the second is the tinted voice. */
export function pairEnds(note: Pick<Note, "from" | "to">): [NoteEnd, NoteEnd] {
  const [from, to] = [note.from, note.to];
  const first = rank(from) - rank(to) || (place(from) < place(to) ? -1 : 1);
  return first <= 0 ? [from, to] : [to, from];
}

const pairKey = (note: Pick<Note, "from" | "to">): string => pairEnds(note).map(endKey).join("~");

export interface NotePair extends NoteExchange {
  key: string;
  ends: [NoteEnd, NoteEnd];
}

/** Newest first, ties by id, as the server orders them. */
const newerFirst = (a: Pick<Note, "createdAt" | "id">, b: Pick<Note, "createdAt" | "id">): number =>
  b.createdAt === a.createdAt ? (b.id > a.id ? 1 : -1) : b.createdAt > a.createdAt ? 1 : -1;

/** The exchanges as rows, one per pair of ends a person can tell apart. */
export function notePairs(exchanges: readonly NoteExchange[]): NotePair[] {
  const pairs = new Map<string, NotePair>();
  for (const exchange of exchanges) {
    const key = pairKey(exchange.last);
    const known = pairs.get(key);
    const { last, foundInLast } = known && newerFirst(known.last, exchange.last) < 0 ? known : exchange;
    pairs.set(key, { key, ends: pairEnds(last), last, foundInLast, notes: (known?.notes ?? 0) + exchange.notes, unread: (known?.unread ?? 0) + exchange.unread });
  }
  return [...pairs.values()].sort((a, b) => newerFirst(a.last, b.last));
}

/** Whether a note went between the pair's two ends. */
export function ofPair(pair: Pick<NotePair, "key">): (note: Note) => boolean {
  return (note) => pairKey(note) === pair.key;
}

/**
 * The session to read the pair's notes from. There is no route for a pair, so one end's notes are
 * read and the other's kept; the server gives no pair without a session on a host of the reader's.
 */
export function pairSource(pair: Pick<NotePair, "ends">): (NoteSessionRef & { endedAt?: string }) | null {
  return endRef(pair.ends[0]) ?? endRef(pair.ends[1]);
}

/** The notes of both lists once each, oldest first. The later list wins: it was read later. */
export function mergeNotes<T extends Note>(...lists: readonly (readonly T[])[]): T[] {
  const byId = new Map<string, T>();
  for (const list of lists) for (const note of list) byId.set(note.id, note);
  return [...byId.values()].sort((a, b) => -newerFirst(a, b));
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

/** Where `words` are in a text, without regard to case; null when they are not there. */
function find(text: string, words: string): number | null {
  // A few letters change length in lower case; the place found there is not the place here.
  const folded = text.toLowerCase();
  const at = folded.length === text.length ? folded.indexOf(words.toLowerCase()) : text.indexOf(words);
  return at < 0 ? null : at;
}

/** A note on one line, in three parts; the middle one is what was looked for, when the note has it. */
export interface NotePreview {
  before: string;
  found: string;
  after: string;
}

/** How much of the text stays before what was found, so the row shows the match. */
const LEAD = 12;

export function notePreview(text: string, words: string): NotePreview {
  const line = text.replace(/\s+/g, " ").trim();
  const looked = words.replace(/\s+/g, " ").trim();
  const at = looked ? find(line, looked) : null;
  if (at === null) return { before: line, found: "", after: "" };
  // By character, so a cut never leaves half of one.
  const lead = [...line.slice(0, at)];
  return {
    before: lead.length > LEAD ? `…${lead.slice(-LEAD).join("")}` : lead.join(""),
    found: line.slice(at, at + looked.length),
    after: line.slice(at + looked.length),
  };
}
