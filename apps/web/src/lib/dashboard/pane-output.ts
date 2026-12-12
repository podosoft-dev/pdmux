/**
 * Each drawn pane's "show output", by slot id, so a session's row can open the output of the pane
 * that shows it. The output sheet is the pane's own (`TerminalPane`'s history): there is one
 * viewer, and a row only asks for it.
 *
 * It used to find the pane's output button in the DOM and click it. On a phone that button is not
 * there: the pane's buttons are lent to the terminal's header and the output is a menu item
 * (2026-12 review). A registration does not care where the button is drawn.
 */
const openers = new Map<string, () => void>();

/** Called by the pane's actions while drawn; returns what takes the registration back. */
export function registerPaneOutput(slotId: string, open: () => void): () => void {
  openers.set(slotId, open);
  return () => {
    if (openers.get(slotId) === open) openers.delete(slotId);
  };
}

/** Opens the slot's output once its pane is drawn; false when it is not within `waitMs`. */
export async function openPaneOutput(slotId: string, waitMs = 2000): Promise<boolean> {
  for (const end = Date.now() + waitMs; ; ) {
    const open = openers.get(slotId);
    if (open) {
      open();
      return true;
    }
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
