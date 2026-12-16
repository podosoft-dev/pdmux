/** The shell's state as the run page and a session's buttons read it: no host, no pane, and a stream the spec speaks for (`window.runsChanged`). */
export function useShellState(): unknown {
  return {
    feed: {
      hosts: [],
      onWorkflowsChanged: (listener: () => void) => {
        (window as unknown as { runsChanged?: () => void }).runsChanged = listener;
        return () => undefined;
      },
      onClaimsChanged: () => () => undefined,
    },
    layout: { slots: [], sidebarOpen: false },
    relay: null,
    relayStatus: "idle",
    hostTransports: {},
    paneCutOff: () => false,
    apply: () => undefined,
  };
}
export function provideShellState(): unknown {
  return useShellState();
}
