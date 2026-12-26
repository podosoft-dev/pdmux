/** Gives the keyboard back to the terminal of the pane in focus, or of the only pane; else to nothing. */
export function focusTerminal(root: ParentNode = document): void {
  const panes = [...root.querySelectorAll<HTMLElement>("[data-pdmux-pane]")];
  const pane = panes.find((one) => one.dataset.pdmuxFocused === "true") ?? (panes.length === 1 ? panes[0] : undefined);
  const input = pane?.querySelector<HTMLElement>("[data-pdmux-surface] textarea");
  if (input) input.focus({ preventScroll: true });
  else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}
