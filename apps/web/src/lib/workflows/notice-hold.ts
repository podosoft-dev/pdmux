/**
 * What a notify step with a key says about itself on the run page: that it was held back, when the last
 * one went out and how many were held since, or that it sent after holding some. The engine's step output
 * is stored data, so every field is checked before it is read (`notify-hold.ts` in the API).
 */
import { fmt } from "#lib/i18n/index.js";

export interface NoticeHoldCopy {
  noticeHeld: string;
  noticeSentAfterHeld: string;
}

/** The sentence for a notify step's output, or null for any other step or a notify without a key. */
export function noticeHoldSentence(nodeType: string, output: Record<string, unknown> | null, copy: NoticeHoldCopy, time: (iso: string) => string): string | null {
  if (nodeType !== "notify" || !output) return null;
  if (output.held === true && typeof output.lastSentAt === "string" && typeof output.heldCount === "number") {
    return fmt(copy.noticeHeld, { time: time(output.lastSentAt), count: String(output.heldCount) });
  }
  if (output.held === false && output.sent !== false && typeof output.heldBefore === "number" && output.heldBefore > 0) {
    return fmt(copy.noticeSentAfterHeld, { count: String(output.heldBefore) });
  }
  return null;
}
