import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";

type KeepCopy = Pick<Messages["notes"], "keepZero" | "keepZeroNow" | "keepLess" | "keepLessOne">;

/**
 * What saving a retention of `days` does, where the number alone does not say it: 0 is not "for
 * ever", and fewer days than now deletes notes that are there. "" when nothing needs saying.
 */
export function keepMeaning(days: number, saved: number, copy: KeepCopy): string {
  if (days === 0) return saved > 0 ? `${copy.keepZero} ${copy.keepZeroNow}` : copy.keepZero;
  if (days >= saved) return "";
  return days === 1 ? copy.keepLessOne : fmt(copy.keepLess, { days });
}
