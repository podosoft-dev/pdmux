/**
 * The one word for where a host stands: connected, "disconnected 43d", never connected, or
 * disabled. The header chip, the hosts table, the home list and the sidebar's dots all say it
 * through this function, so the same host is never "online" in one place and "connected" in
 * another. Pure, so it is tested without a component.
 *
 * A desktop-shared host adds two quiet words: no link and the desktop app away (waiting for the app), or
 * a blocked link with the app away. A host with a link whose agent is not connected is an ordinary
 * disconnected host: the computer is off, not the app. `hostLinkSentence` is the detail's one sentence for the same case.
 */
import { disconnectedWords } from "#lib/dashboard/disconnected.js";
import { desktopLink } from "#lib/dashboard/map.js";
import { standing } from "./host-filters.js";
import type { HostView } from "#lib/dashboard/types.js";
import type { Messages } from "#lib/i18n/messages.js";

type Standing = Pick<HostView, "enabled" | "online" | "lastSeenAt" | "origin">;

export function hostStandingWords(host: Standing, now: number, t: Messages): string {
  const where = standing(host);
  if (where === "connected") return t.hostsPage.connected;
  if (where === "disconnected" && !host.enabled) return t.dash.hosts.disabled;
  const link = desktopLink(host);
  if (host.enabled && link === "waiting") return t.hostsPage.link.waiting;
  if (host.enabled && link === "blocked") return t.hostsPage.link.blocked;
  return disconnectedWords(host.lastSeenAt, now, {
    disconnected: t.shellNav.list.disconnected,
    never: t.shellNav.list.neverConnected,
    days: t.shellNav.list.days,
    hours: t.pdmux.pane.activity.hours,
    minutes: t.pdmux.pane.activity.minutes,
  });
}

/** The detail's sentence on how a desktop-shared host is reached; `null` for every other host. */
export function hostLinkSentence(host: Pick<HostView, "origin">, t: Messages): string | null {
  switch (desktopLink(host)) {
    case "direct": return t.hostsPage.link.direct;
    case "app": return t.hostsPage.link.app;
    case "appBlocked": return t.hostsPage.link.appBlockedSentence;
    case "blocked": return t.hostsPage.link.blockedSentence;
    case "offline": return t.hostsPage.link.offlineSentence;
    case "waiting": return t.hostsPage.link.away;
    default: return null;
  }
}
