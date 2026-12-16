/** The shell the run page reads, with no server behind it: no hosts, the list column folded, and a change only when the test announces one. */
const listeners = new Set<() => void>();
const shell = {
  feed: {
    hosts: [],
    onWorkflowsChanged(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
  layout: { sidebarOpen: false, slots: [] },
  toggleList(): void {},
};
export const useShellState = (): typeof shell => shell;
addEventListener("workflows-changed", () => listeners.forEach((listener) => listener()));
