import { cutText } from "../common/text-cut";
import type { NoticeCopy } from "./notice-copy";

/**
 * A message that is longer than the notifier keeps is cut, and the cut says so: the sentence ends the message inside the
 * limit, so a reader knows that there is more and, when the notice has a link, where it is.
 *
 * ⚠ TEMPORARY HOME. The channels cut again by their own limits and some drop the link (PodoKit's notifier fix, which
 * also takes a `truncated` flag on the request). Once that release is in, this sentence is replaced by passing the flag.
 * Until then pdmux says it itself, the same on every channel; a message within the limit is left exactly as it is.
 */
export function fitMessage(message: string, max: number, copy: NoticeCopy, hasLink: boolean): string {
  const whole = cutText(message, max);
  if (!whole.truncated) return whole.text;
  const sentence = `\n\n${hasLink ? copy.cut.withLink : copy.cut.bare}`;
  const room = Math.max(0, max - Array.from(sentence).length);
  return `${cutText(message, room).text}${sentence}`;
}
