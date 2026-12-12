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

export function matchesChip(host: HostView, chip: HostChip): boolean {
  if (chip === "online") return host.enabled && host.online;
  if (chip === "update") return offersUpdate(host.agentVersionState);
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

/** The heaviest AI usage window a host reports, for the table's one usage cell. */
export function topUsage(
  agents: readonly { provider: string; windows: readonly { usedPct: number }[] }[],
): { provider: string; usedPct: number } | null {
  let top: { provider: string; usedPct: number } | null = null;
  for (const agent of agents) {
    for (const window of agent.windows) {
      if (!Number.isFinite(window.usedPct)) continue;
      if (!top || window.usedPct > top.usedPct) top = { provider: agent.provider, usedPct: window.usedPct };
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
