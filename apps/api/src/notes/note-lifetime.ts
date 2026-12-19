import { MoreThan, type FindOperator } from "typeorm";

import type { SessionNote } from "./session-note.entity";

/**
 * How long a note lives, twice over: the session can RECEIVE it for a day at most
 * (`NOTE_LIMITS.ttlSec`), and people can READ it for the organization's
 * `sessionNoteRetentionDays` (`docs/SESSION-NOTES.md` §1).
 *
 * ⚠ THIS FILE IS THE ONLY PLACE THAT SAYS WHETHER A SESSION CAN STILL RECEIVE A NOTE: while
 * `expiresAt` is ahead. A tmux id (`$3`) is used again by the next session, so a row kept for
 * people must never read as one of that session's notes. Whatever ends a note's delivery (a
 * note pushed out, a session that ended) writes `endDelivery`, and every query of what a session
 * receives, of how many it holds and of what is unread reads `deliverableAt`.
 *
 * The same rule in the three forms the callers need: a `find` condition, SQL, and a row.
 */
export function deliverableAt(now: number): { expiresAt: FindOperator<Date> } {
  return { expiresAt: MoreThan(new Date(now)) };
}

/** `deliverableAt` for a query written out; the note's alias is `note` and `:now` is its parameter. */
export const DELIVERABLE_SQL = 'note."expiresAt" > :now';

export function isDeliverable(row: Pick<SessionNote, "expiresAt">, now: number): boolean {
  return row.expiresAt.getTime() > now;
}

/** What ends a note's delivery and leaves its text to people. A kept note holds no place in the dedupe index. */
export function endDelivery(now: number): { expiresAt: Date; dedupeKey: null } {
  return { expiresAt: new Date(now), dedupeKey: null };
}

/** A note sent at this time or before is past its retention. */
export function keptSince(now: number, retentionDays: number): Date {
  return new Date(now - retentionDays * 24 * 60 * 60 * 1000);
}

/**
 * The notes people may read: the ones a session can still receive, and the ones inside the
 * retention (`:since`, `keptSince`). A row without text is only a place in a sender's limit.
 */
export const READABLE_SQL = `(${DELIVERABLE_SQL} OR note."createdAt" > :since) AND note."text" <> ''`;
