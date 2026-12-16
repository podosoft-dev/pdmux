/** The shell the run page reads, with no server behind it: no hosts, the list column folded unless the address opens it, and a change only when the test announces one. */
const listeners = new Set<() => void>();
const shell = {
  feed: {
    hosts: [],
    onWorkflowsChanged(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
  layout: { sidebarOpen: new URLSearchParams(location.search).has("list-open"), slots: [] },
  toggleList(): void {},
};
export const useShellState = (): typeof shell => shell;
addEventListener("workflows-changed", () => listeners.forEach((listener) => listener()));
