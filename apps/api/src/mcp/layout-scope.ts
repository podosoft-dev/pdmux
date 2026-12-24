/**
 * A saved layout belongs to a person, not to one fleet, and the server keeps it as the screen sent it:
 * its panes, git and files targets and host cards may name hosts of another organization. A token works
 * in one scope, so what it is given leaves those out.
 */

/** How deep a layout is walked; what lies deeper is left out. */
const DEPTH = 32;

export interface ScopedLayoutPayload {
  payload: Record<string, unknown>;
  /** Something was left out. */
  partial: boolean;
}

export function layoutInScope(payload: Record<string, unknown>, reachable: ReadonlySet<string>): ScopedLayoutPayload {
  let partial = false;
  // Host cards are keyed by the host id.
  const cards = (value: unknown): unknown => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const entries = Object.entries(value);
    const kept = entries.filter(([hostId]) => reachable.has(hostId));
    if (kept.length < entries.length) partial = true;
    return Object.fromEntries(kept);
  };
  const walk = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value !== "object") return value;
    const hostId = (value as { hostId?: unknown }).hostId;
    if (depth > DEPTH || (typeof hostId === "string" && !reachable.has(hostId))) {
      partial = true;
      return null;
    }
    // A pane's place in the grid is its index, so a pane left out stays as an empty cell.
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(key === "cards" ? cards(item) : item, depth + 1)]));
  };
  const clean = walk(payload, 0) as Record<string, unknown> | null;
  return { payload: clean ?? {}, partial };
}
