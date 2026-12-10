/**
 * Which host the panel at the foot of the column shows, and its folded one-line summary.
 *
 * The panel follows what the person is working on: the host of the focused pane. A host
 * clicked in the column takes over until a pane takes the focus again, so a look at
 * another machine does not have to fight the grid, and the next pane click hands the
 * panel back to the grid.
 */
import type { TerminalLayout } from "@pdmux/core";
import type { HostResources } from "@pdmux/ui";

/** A host clicked in the column, with the focus the grid had at that moment. */
export interface HostPick {
  hostId: string;
  focusId: string | null;
}

/** The host whose terminal holds the grid's focus, if a pane holds it. */
export function focusedHostId(layout: Pick<TerminalLayout, "slots" | "focusId">): string | null {
  if (!layout.focusId) return null;
  return layout.slots.find((slot) => slot?.id === layout.focusId)?.hostId ?? null;
}

/**
 * The pick stands while the focus is still the one it was made under; a focus change
 * means a pane was chosen since, and that pane's host wins. A focused empty cell has no
 * host, so the pick stays rather than blanking the panel.
 */
export function panelHostId(pick: HostPick | null, layout: Pick<TerminalLayout, "slots" | "focusId">): string | null {
  if (pick && pick.focusId === layout.focusId) return pick.hostId;
  return focusedHostId(layout) ?? pick?.hostId ?? null;
}

/** `CPU 17% · MEM 33%`, or `null` when neither is known (offline, or no report yet). */
export function panelSummary(resources: Pick<HostResources, "cpuPct" | "memPct">): string | null {
  const parts: string[] = [];
  if (typeof resources.cpuPct === "number") parts.push(`CPU ${Math.round(resources.cpuPct)}%`);
  if (typeof resources.memPct === "number") parts.push(`MEM ${Math.round(resources.memPct)}%`);
  return parts.length ? parts.join(" · ") : null;
}
