import { ApiError } from "@podosoft/podokit-api-client";
import type { Note, NoteEnd, SessionNote } from "./types";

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
