import type { RelativeAge, UsageReset } from "@pdmux/core";
import type { HostView } from "#lib/dashboard/types.js";
import { offersUpdate } from "#lib/dashboard/agent-update.js";
import { hostAddress } from "#lib/dashboard/map.js";

/**
 * The hosts page's decisions, kept out of the component so they are tested without a browser.
 *
 * The page filters with chips (contract §7, the hosts page): everything, connected, an update to
 * offer, never connected. A chip that would select nothing beyond "all" is not drawn — the page
 * does not offer a question whose answer is always "none".
 */
export type HostChip = "all" | "online" | "update" | "never";
export const HOST_CHIPS: readonly HostChip[] = ["all", "online", "update", "never"];

/**
 * An update is offered only to an agent that has connected at least once. A host that never
 * connected has no agent to update (its version is `unknown` because nothing reported one), and
 * counting it made "Update available" equal the number of hosts nobody had installed yet.
 */
export function updateOffered(host: HostView): boolean {
  return host.lastSeenAt !== null && offersUpdate(host.agentVersionState);
}

/** Where a host stands, in the order the table lists them. */
export type HostStanding = "connected" | "disconnected" | "never";
export function standing(host: Pick<HostView, "lastSeenAt" | "enabled" | "online">): HostStanding {
  if (host.lastSeenAt === null) return "never";
  return host.enabled && host.online ? "connected" : "disconnected";
}

const STANDING_ORDER: Record<HostStanding, number> = { connected: 0, disconnected: 1, never: 2 };

/**
 * The table's order before anyone sorts: connected, then disconnected (the most recently seen
 * first), then never connected. Within a group the fleet's own order (`sortOrder`) holds.
 */
export function fleetOrder(hosts: readonly HostView[]): HostView[] {
  return [...hosts].sort((a, b) => {
    const group = STANDING_ORDER[standing(a)] - STANDING_ORDER[standing(b)];
    if (group !== 0) return group;
    if (standing(a) === "disconnected") {
      const seen = Date.parse(b.lastSeenAt ?? "") - Date.parse(a.lastSeenAt ?? "");
      if (Number.isFinite(seen) && seen !== 0) return seen;
    }
    return a.sortOrder - b.sortOrder;
  });
}

export function matchesChip(host: HostView, chip: HostChip): boolean {
  if (chip === "online") return host.enabled && host.online;
  if (chip === "update") return updateOffered(host);
  if (chip === "never") return host.lastSeenAt === null;
  return true;
}

/** Counts per chip; `all` is the whole fleet. */
export function chipCounts(hosts: readonly HostView[]): Record<HostChip, number> {
  const counts: Record<HostChip, number> = { all: 0, online: 0, update: 0, never: 0 };
  for (const host of hosts) for (const chip of HOST_CHIPS) if (matchesChip(host, chip)) counts[chip] += 1;
  return counts;
}

/** The chips worth drawing: `all` always; the rest only when they select something. */
export function shownChips(counts: Record<HostChip, number>, active: HostChip): HostChip[] {
  return HOST_CHIPS.filter((chip) => chip === "all" || chip === active || counts[chip] > 0);
}

/**
 * The DISPLAYED name and address, so a search cannot match on something no row shows (`127`
 * would otherwise select the whole fleet on a loopback address none of them print).
 */
export function matchesSearch(host: HostView, needle: string): boolean {
  const query = needle.trim().toLowerCase();
  if (!query) return true;
  return [host.label, hostAddress(host) ?? "", host.os ?? ""].join(" ").toLowerCase().includes(query);
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How much notice the list gives before the server's sweep takes a host. */
const REMOVAL_WARN_DAYS = 7;

export type RemovalNote = { kind: "due" } | { kind: "soon"; days: number };

/**
 * A warning BEFORE the reaper, not a row that quietly disappears between two visits. 0 is the
 * off switch, and a host that never connected is never swept (the server's `lastSeenAt < cutoff`
 * cannot match a row with no `lastSeenAt`), so neither gets a warning.
 */
export function removalNote(lastSeenAt: string | null, retentionDays: number, now: number): RemovalNote | null {
  if (retentionDays <= 0 || lastSeenAt === null) return null;
  const days = (now - Date.parse(lastSeenAt)) / DAY_MS;
  if (!Number.isFinite(days)) return null;
  const left = retentionDays - days;
  if (left <= 0) return { kind: "due" };
  if (left > Math.min(REMOVAL_WARN_DAYS, retentionDays)) return null;
  return { kind: "soon", days: Math.max(1, Math.ceil(left)) };
}

/** What the table's one usage cell says of a host. */
export interface TopUsage {
  provider: string;
  usedPct: number;
  reset?: UsageReset;
  age?: RelativeAge;
  /** Another host of the same account measured it. */
  elsewhere?: boolean;
}

/**
 * The heaviest AI usage window a host reports, for the table's one usage cell, with how old that window's value is. An
 * account whose limits have all reset has used nothing: it is named, with its `reset`, where no window is heavier.
 */
export function topUsage(
  agents: readonly { provider: string; windows: readonly Pick<TopUsage, "usedPct" | "age" | "elsewhere">[]; reset?: UsageReset | null; elsewhere?: boolean }[],
): TopUsage | null {
  let top: TopUsage | null = null;
  for (const agent of agents) {
    if (agent.reset && !top) top = { provider: agent.provider, usedPct: 0, reset: agent.reset, elsewhere: agent.elsewhere };
    for (const window of agent.windows) {
      if (!Number.isFinite(window.usedPct)) continue;
      if (!top || window.usedPct > top.usedPct) top = { provider: agent.provider, usedPct: window.usedPct, age: window.age, elsewhere: window.elsewhere };
    }
  }
  return top;
}

/** The chip tone for a usage or load percentage: the same thresholds the column's bars use. */
export function loadKind(pct: number): "danger" | "warning" | "idle" {
  if (pct >= 90) return "danger";
  if (pct >= 75) return "warning";
  return "idle";
}
