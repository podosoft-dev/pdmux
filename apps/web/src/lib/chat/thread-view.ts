/**
 * One session's thread as the chat draws it: which items a filter takes, who is on which side, where a
 * day starts and where what a person has not seen starts. Pure: the components only place what this says.
 */
import { isMyEnd } from "./model";
import { isNoteLine } from "@pdmux/core";
import { endKey, noteFate } from "#lib/notes/thread-model.js";
import type { NoteEnd, SessionNote } from "#lib/notes/types.js";
import type { TimelineItem } from "./timeline";
import type { UnseenRow } from "./types";

export type ChatFilter = { kind: "all" } | { kind: "ai" } | { kind: "notes" } | { kind: "end"; key: string };

/** A note's own end that is not this session. */
export const otherEnd = (note: SessionNote): NoteEnd => (note.direction === "sent" ? note.to : note.from);

/** Whether the person signed in left the note themselves. */
export const isMine = (note: SessionNote): boolean => isMyEnd(note.from);

/** pdmux's own sentence that has a session read its notes. It arrives as the user's prompt and nobody wrote it. */
export const isWake = (item: TimelineItem): boolean => item.kind === "message" && item.message.role === "user" && isNoteLine(item.message.text);

export function matches(item: TimelineItem, filter: ChatFilter, words: string): boolean {
  if (filter.kind === "ai" && item.kind !== "message") return false;
  if (filter.kind === "notes" && item.kind !== "note") return false;
  if (filter.kind === "end" && (item.kind !== "note" || isMine(item.note) || endKey(otherEnd(item.note)) !== filter.key)) return false;
  const looked = words.trim().toLowerCase();
  if (!looked) return true;
  return (item.kind === "note" ? item.note.text : item.message.text).toLowerCase().includes(looked);
}

/** Every other end of the notes read so far, the newest first; the person themselves is not one. */
export function otherEnds(items: readonly TimelineItem[]): NoteEnd[] {
  const ends = new Map<string, NoteEnd>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== "note" || isMine(item.note)) continue;
    const end = otherEnd(item.note);
    if (!ends.has(endKey(end))) ends.set(endKey(end), end);
  }
  return [...ends.values()];
}

/**
 * Where what the person has not seen starts: the earliest of the newest `answers` AI answers and the
 * newest `notes` notes left for this session by others, as the inbox counts them.
 */
export function firstUnseen(items: readonly TimelineItem[], row: Pick<UnseenRow, "notes" | "answers"> | undefined): TimelineItem | null {
  if (!row) return null;
  const answers = items.filter((item) => item.kind === "message" && item.message.role === "assistant");
  const notes = items.filter((item) => item.kind === "note" && item.note.direction === "received" && !isMine(item.note));
  const starts = [
    row.answers > 0 ? answers.slice(-row.answers)[0] : undefined,
    row.notes > 0 ? notes.slice(-row.notes)[0] : undefined,
  ].filter((item): item is TimelineItem => !!item);
  return starts.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))[0] ?? null;
}

export interface Entry {
  item: TimelineItem;
  /** The heading of a day that starts here. */
  day: string | null;
  /** What the person has not seen starts here. */
  fresh: boolean;
  /** An AI answer that needs its head: the one above is not of the same turn. */
  head: boolean;
  /** The messages from here on are of another conversation of the AI than the ones above. */
  switched: boolean;
}

export function entriesOf(
  items: readonly TimelineItem[],
  days: { day(at: string): string; heading(at: string): string },
  from: string | null,
): Entry[] {
  let day = "";
  let turn = "";
  let marked = false;
  let conversation: string | undefined;
  return items.map((item) => {
    const at = days.day(item.at);
    const heading = at === day ? null : days.heading(item.at);
    day = at;
    const fresh = !marked && from !== null && item.at >= from;
    marked ||= fresh;
    const answer = item.kind === "message" && item.message.role === "assistant" ? item.chat.id : "";
    const head = !answer || answer !== turn || !!heading || fresh;
    turn = answer;
    // Nothing is said where one side does not name its conversation.
    const named = item.kind === "message" ? item.chat.conversation : undefined;
    const switched = !!named && !!conversation && named !== conversation;
    if (item.kind === "message") conversation = named;
    return { item, day: heading, fresh, head, switched };
  });
}

/** The newest note that waits for this session to read it: the request to read them stands under it. */
export function lastWaiting(entries: readonly Entry[], now: number): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]?.item;
    if (item?.kind === "note" && item.note.direction === "received" && noteFate(item.note, now).kind === "waiting") return item.key;
  }
  return null;
}
