import type { Note, NoteEnd, NoteExchange, SessionNote } from "./types";

/** Ends and notes for the specs, in the shape `GET /notes/session` and `GET /notes/exchanges` answer. */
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

/** A row of every exchange; `notes` is how many it counts. */
export function exchange(last: Note, notes = 1, unread = 0, foundInLast = true): NoteExchange {
  return { last, notes, unread, foundInLast };
}

/** The pages a reader of `notes` (oldest first) gets, `size` at a time, the way the server cuts them. */
export function pager<T extends Pick<Note, "id">>(notes: () => readonly T[], size: number): (cursor?: string) => { page: T[]; next: string | null } {
  return (cursor) => {
    const newest = [...notes()].reverse();
    const start = cursor === undefined ? 0 : newest.findIndex((one) => one.id === cursor) + 1;
    const page = newest.slice(start, start + size);
    return { page, next: start + size < newest.length ? (page.at(-1)?.id ?? null) : null };
  };
}
