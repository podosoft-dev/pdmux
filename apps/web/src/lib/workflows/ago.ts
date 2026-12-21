import { agoWords } from "#lib/dashboard/disconnected.js";
import type { Messages } from "#lib/i18n/messages.js";

/** "2h ago" or "just now", in the words home and the notes use for the same thing. */
export function agoText(at: string | null | undefined, now: number, t: Messages): string {
  return agoWords(at, now, {
    ago: t.overview.home.approvalAge,
    justNow: t.overview.terminals.justNow,
    days: t.shellNav.list.days,
    hours: t.pdmux.pane.activity.hours,
    minutes: t.pdmux.pane.activity.minutes,
  });
}
