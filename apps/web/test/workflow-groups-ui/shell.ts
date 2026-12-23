import { connection } from "./upgrade.svelte";
/** The shell the run page reads, with no server behind it: no hosts, the list column folded unless the address opens it, and a change only when the test announces one. */
const listeners = new Set<() => void>();
const shell = {
  feed: {
    get stale() { return connection.stale; },
    hosts: [],
    now: Date.parse("2026-12-16T03:21:07Z"),
    onWorkflowsChanged(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
  layout: { sidebarOpen: new URLSearchParams(location.search).has("list-open"), slots: [] as unknown[] },
  view: "page",
  /** A terminal opened here has no host to reach, so nothing is asked of the relay. */
  relay: {}, relayStatus: "idle", hostTransports: {}, sharedSessions: [], paneCutOff: (): boolean => false,
  toggleList(): void {},
  /** What opening a session asks of the grid, for the test to read: the cell, and what was put into it. */
  apply(layout: { sidebarOpen: boolean; slots: unknown[] }): void { shell.layout = layout; },
  revealPane(index: number): void { document.documentElement.dataset.revealed = JSON.stringify([index, shell.layout.slots[index] ?? null]); },
};
export const useShellState = (): typeof shell => shell;
addEventListener("workflows-changed", () => listeners.forEach((listener) => listener()));
