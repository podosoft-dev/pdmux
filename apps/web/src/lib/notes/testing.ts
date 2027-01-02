import { ApiError } from "@podosoft/podokit-api-client";
import type { Note, NoteEnd, NotePage, SessionNote } from "./types";

/** Ends and notes for the specs, in the shape `GET /notes/session` answers. */
export const HOST_A = "11111111-1111-4111-8111-111111111111";
export const HOST_B = "22222222-2222-4222-8222-222222222222";

type Session = Extract<NoteEnd, { hidden: false }>;

export function session(name: string, more: Partial<Session> = {}): Session {
  const end = { hostId: HOST_A, hostLabel: "build-01", backend: "tmux" as const, sessionKey: `$${name.length}`, ended: false, endedAt: null, ...more };
  return { kind: "session", hidden: false, key: `${end.hostId} ${end.sessionKey} ${end.endedAt}`, name, ...end };
}

/** A sender that is no session; `key` tells apart two of one name. */
export const sender = (kind: "person" | "run" | "pdmux", name: string, key = `${kind} ${name}`): NoteEnd => ({ kind, key, name });

export const HIDDEN: NoteEnd = { kind: "session", hidden: true };

/** `minute` places the note on 2026-12-18 from 01:00 UTC on. */
export function at(minute: number): string {
  return new Date(Date.parse("2026-12-18T01:00:00.000Z") + minute * 60_000).toISOString();
}

export function note(id: string, from: NoteEnd, to: NoteEnd, more: Partial<SessionNote> = {}): SessionNote {
  return { id, from, to, kind: "text", text: `note ${id}`, createdAt: at(0), readAt: null, readBy: null, deliverable: true, direction: "received", ...more };
}

/** Some characters that change with the value, as the hashes of the server do. */
function short(value: unknown, length: number): string {
  let [a, b] = [0x811c9dc5, 0x1000193];
  for (const one of JSON.stringify(value)) {
    a = Math.imul(a ^ one.codePointAt(0)!, 0x01000193);
    b = Math.imul(b ^ one.codePointAt(0)!, 0x5bd1e995) ^ (b >>> 13);
  }
  return ((a >>> 0).toString(36).padStart(7, "0") + (b >>> 0).toString(36).padStart(7, "0")).slice(-length);
}

/** `revOf` of the server: what names the note, what it says and whether it was read, and its two ends. */
export const revOf = (one: Omit<Note, "rev">): string =>
  short(one.id, 6) + short([one.kind, one.text, one.createdAt, one.readAt, one.readBy, !one.readAt && one.deliverable], 5) + short([one.from, one.to], 5);

/** The `rev` of each note of a page, and with `since` those of `all` under it down to then, `most` in one answer. */
export function revised<T extends Note>(all: readonly T[], page: readonly T[], next: string | null, since?: string, most = 500): Pick<NotePage, "revs" | "revsNext"> & { notes: T[] } {
  const notes = page.map((one) => ({ ...one, rev: revOf(one) }));
  if (!since) return { notes };
  const under = next === null ? [] : pager(() => all.filter((one) => one.createdAt >= since), Infinity)(next, all.length + 1).page;
  const last = under[most - 1];
  return { notes, revs: under.slice(0, most).map(revOf).join(""), revsNext: under.length > most ? `${last!.createdAt} ${last!.id}` : null };
}

/**
 * The pages a reader of `notes` gets, the way the server cuts them: `limit` notes, at most `max` and that many without
 * one. ⚠ A CURSOR IS THE TIME AND THE ID OF A PAGE'S LAST NOTE, not that note: it holds also once the note is gone.
 */
export function pager<T extends Pick<Note, "id" | "createdAt">>(notes: () => readonly T[], max: number): (cursor?: string, limit?: number) => { page: T[]; next: string | null } {
  const place = (one: T): string => `${one.createdAt} ${one.id}`;
  return (cursor, limit = max) => {
    if (!Number.isInteger(limit) || limit < 1 || limit > max) throw new ApiError("VALIDATION_ERROR", "Request validation failed: limit", 400);
    const newest = [...notes()].sort((a, b) => (place(a) < place(b) ? 1 : -1)).filter((one) => cursor === undefined || place(one) < cursor);
    const page = newest.slice(0, limit);
    return { page, next: newest.length > limit ? place(page.at(-1)!) : null };
  };
}
