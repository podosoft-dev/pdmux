// The build check can change between two visits to the same page.
export const updated = $state({
  current: false,
  async check(): Promise<boolean> {
    updated.current ||= document.documentElement.dataset.upgraded === "yes";
    return updated.current;
  },
});
export const connection = $state({ stale: false });
addEventListener("disconnected", () => (connection.stale = true));
addEventListener("reconnected", () => (connection.stale = false));
