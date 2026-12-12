/**
 * The one word for where a host stands: connected, "disconnected 43d", never connected, or
 * disabled. The header chip, the hosts table, the home list and the sidebar's dots all say it
 * through this function, so the same host is never "online" in one place and "connected" in
 * another. Pure, so it is tested without a component.
 */
import { disconnectedWords } from "#lib/dashboard/disconnected.js";
import { standing } from "./host-filters.js";
import type { HostView } from "#lib/dashboard/types.js";
import type { Messages } from "#lib/i18n/messages.js";

export function hostStandingWords(host: Pick<HostView, "enabled" | "online" | "lastSeenAt">, now: number, t: Messages): string {
  const where = standing(host);
  if (where === "connected") return t.hostsPage.connected;
  if (where === "disconnected" && !host.enabled) return t.dash.hosts.disabled;
  return disconnectedWords(host.lastSeenAt, now, {
    disconnected: t.shellNav.list.disconnected,
    never: t.shellNav.list.neverConnected,
    days: t.shellNav.list.days,
    hours: t.pdmux.pane.activity.hours,
    minutes: t.pdmux.pane.activity.minutes,
  });
}
