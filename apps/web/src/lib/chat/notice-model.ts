/** What decides how a person learns of a message: the number at a session, where an arrival is told, what a preview says. */
import { unseenOf } from "./model";
import type { Arrival } from "./chat-inbox.svelte";
import type { ChatLine, UnseenRow, Waiting } from "./types";

/** The number at a session, mine: what is unseen, and whether its AI waits (then at least 1). */
export function chatMark(row: Pick<UnseenRow, "notes" | "answers" | "waiting"> | undefined): { count: number; waiting: boolean } {
  const unseen = unseenOf(row);
  const waiting = Boolean(row?.waiting);
  return { count: waiting && unseen === 0 ? 1 : unseen, waiting };
}

export type ArrivalRoute = "nothing" | "pane" | "notice";

export interface ArrivalPlace {
  /** `ChatInbox.watching`: the session whose thread's end is on screen. */
  watching: string | null;
  /** A pane of this window that is on screen shows this session. */
  paneShows: (key: string) => boolean;
  /** The row of this session in the list of chats is on screen, which says what is new. */
  listed: (key: string) => boolean;
}

export function routeArrival(key: string, place: ArrivalPlace): ArrivalRoute {
  if (place.watching === key) return "nothing";
  if (place.paneShows(key)) return "pane";
  return place.listed(key) ? "nothing" : "notice";
}

/** One card over a pane. `ask` set: it stays until it is answered. */
export interface Preview {
  row: UnseenRow;
  /** The newest message, or null for an ask alone. */
  line: ChatLine | null;
  ask: Waiting | null;
  /** How many came since the card appeared. */
  count: number;
}

/** A second arrival takes the card's place; an ask is not replaced by a message. */
export function mergePreview(previous: Preview | undefined, arrival: Arrival): Preview {
  const ask = arrival.waiting ?? previous?.ask ?? null;
  const line = arrival.message?.line ?? (arrival.waiting ? null : (previous?.line ?? null));
  return { row: arrival.row, line, ask, count: (previous?.count ?? 0) + (arrival.message?.count ?? 1) };
}

/** The text of the card or the notice. */
export const previewText = (preview: Pick<Preview, "line" | "ask">): string => preview.ask?.text ?? preview.line?.text ?? "";
