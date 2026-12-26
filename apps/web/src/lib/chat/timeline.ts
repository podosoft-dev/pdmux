import type { Message, Provider } from "#lib/conversations/model.js";
import type { SessionNote } from "#lib/notes/types.js";

/** A session's notes and its AI chats in one order. Pure: the reading is `ChatThread`'s, the drawing the components'. */

export type TimelineItem =
  | { kind: "note"; key: string; at: string; note: SessionNote }
  | { kind: "message"; key: string; at: string; message: Message; chat: { id: string; provider: Provider; conversation?: string } };

export interface TimelineSource {
  /** What was read of it so far, oldest first. */
  items: readonly TimelineItem[];
  /** Whether older items are still to be read. A source that could not be read has none. */
  more: boolean;
}

export interface Timeline {
  items: TimelineItem[];
  /** Whether a step back would show anything older. */
  more: boolean;
  /**
   * The sources to read on for that step, by index: the ones the oldest part waits for. Reading a
   * source that is further back already would show nothing.
   */
  next: number[];
}

/**
 * ⚠ AN ITEM WAITS UNTIL EVERYTHING AFTER IT IS KNOWN. While a source has older items to read, what the
 * other sources have from before (or at) the oldest it gave is held back. Shown at once, a chat with one
 * page read would put last week's notes right above today's answer, and the next page would push in
 * between them, under the reader's eyes.
 */
export function mergeTimeline(sources: readonly TimelineSource[]): Timeline {
  const floors = sources.map((source) => (source.more ? (source.items[0]?.at ?? null) : ""));
  // A source with more to come and nothing read yet: nothing is known to be in order.
  const unread = floors.flatMap((floor, index) => (floor === null ? [index] : []));
  if (unread.length > 0) return { items: [], more: true, next: unread };

  const shown = sources.map((source, index) =>
    source.items.filter((item) => floors.every((floor, other) => other === index || !floor || item.at > floor)),
  );
  const highest = floors.reduce<string>((top, floor) => (floor && floor > top ? floor : top), "");
  return {
    items: inOrder(shown),
    more: highest !== "",
    next: floors.flatMap((floor, index) => (floor && floor === highest ? [index] : [])),
  };
}

/** Oldest first. Items of one time keep one order whatever was read when: by source, then as the source has them. */
function inOrder(lists: readonly (readonly TimelineItem[])[]): TimelineItem[] {
  const at = lists.map(() => 0);
  const merged: TimelineItem[] = [];
  for (;;) {
    let first = -1;
    for (let index = 0; index < lists.length; index += 1) {
      const item = lists[index]?.[at[index] ?? 0];
      const best = first < 0 ? undefined : lists[first]?.[at[first] ?? 0];
      if (item && (!best || item.at < best.at)) first = index;
    }
    const item = first < 0 ? undefined : lists[first]?.[at[first] ?? 0];
    if (!item) return merged;
    merged.push(item);
    at[first] = (at[first] ?? 0) + 1;
  }
}
