import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { NoteTimes } from "./note-times";
import type { NoteFate } from "./thread-model";

type Copy = Pick<Messages["notes"], "readAt" | "markedAt" | "notReadYet" | "endedUnread" | "expiredUnread" | "pushedUnread" | "unread">;

/** What became of a note left at `left`, in the words every screen has for it. */
export function fateWords(what: NoteFate, left: string, copy: Copy, times: NoteTimes): string {
  const at = (read: string): string => (times.day(read) === times.day(left) ? times.clock(read) : `${times.date(read)} ${times.clock(read)}`);
  if (what.kind === "read") return fmt(copy.readAt, { time: at(what.at) });
  if (what.kind === "marked") return fmt(copy.markedAt, { time: at(what.at) });
  return { waiting: copy.notReadYet, ended: copy.endedUnread, expired: copy.expiredUnread, pushed: copy.pushedUnread, unread: copy.unread }[what.kind];
}
